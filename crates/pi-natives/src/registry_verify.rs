//! Zero-DOM native cryptographic and structural verification for cached
//! model-preset registry states (`state.json`).
//!
//! Parses raw `state.json` UTF-8 bytes into a flat slice arena using reusable
//! stacks (zero per-object `Vec`, `String`, or `BTreeMap` allocations), streams
//! canonical JSON directly into a hardware-accelerated SHA-256 hasher, and
//! enforces document safety rules, Unicode NFKD/homoglyph identity policies,
//! and profile-to-preset references in a single Rust pass.

use std::{
	borrow::Cow,
	cmp::Ordering,
	collections::{HashMap, HashSet},
	fmt::Write as _,
	sync::OnceLock,
};

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use rayon::prelude::*;
use regex::Regex;
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

const SOURCE_REPOSITORY: &str = "https://github.com/Yeachan-Heo/gajae-code";
const RESERVED_IDENTITY_PREFIXES: [&str; 5] = ["gjc-", "gajae-", "system-", "internal-", "__"];
const THINKING_SUFFIXES: [&str; 9] =
	["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"];

/// Verification outcome for one `history` generation inside `state.json`.
#[napi(object)]
pub struct NativeRegistryGenerationVerification {
	/// True only when every non-signature check in `validateGenerationUncached`
	/// passed verbatim.
	pub ok: bool,
	/// Optional diagnostic reason when `ok` is false (callers fall back to JS
	/// for exact error formatting).
	pub reason: Option<String>,
	/// Canonical JSON of `manifest.signed` for Ed25519 signature verification.
	pub manifest_signed_canonical_json: Option<String>,
}

/// Verification outcome for an entire `state.json` buffer.
#[napi(object)]
pub struct NativeRegistryStateVerification {
	/// True when the top-level JSON and `history` array were parsed cleanly.
	pub ok:          bool,
	/// Per-generation verification outcomes matching `state.history` indices.
	pub generations: Vec<NativeRegistryGenerationVerification>,
}

#[inline]
const fn is_unsafe_field_name(key: &str) -> bool {
	// Matches (?i)^(?:headers?|api[_-]?key|base[_-]?
	// url|secret|password|command|script|extraBody)$
	match key.len() {
		6 => {
			key.eq_ignore_ascii_case("header")
				|| key.eq_ignore_ascii_case("apikey")
				|| key.eq_ignore_ascii_case("secret")
				|| key.eq_ignore_ascii_case("script")
		},
		7 => {
			key.eq_ignore_ascii_case("headers")
				|| key.eq_ignore_ascii_case("api_key")
				|| key.eq_ignore_ascii_case("api-key")
				|| key.eq_ignore_ascii_case("baseurl")
				|| key.eq_ignore_ascii_case("command")
		},
		8 => {
			key.eq_ignore_ascii_case("base_url")
				|| key.eq_ignore_ascii_case("base-url")
				|| key.eq_ignore_ascii_case("password")
		},
		9 => key.eq_ignore_ascii_case("extraBody"),
		_ => false,
	}
}

#[inline]
const fn may_contain_secret(bytes: &[u8]) -> bool {
	// Every match of SAFE_REGISTRY_SECRET_RE contains one of:
	//   - "sk-" (case-insensitive)
	//   - "gh[opusr]_" (case-insensitive)
	//   - "akia" (case-insensitive)
	//   - "bearer" + whitespace (case-insensitive)
	if bytes.len() < 8 {
		return false;
	}
	let end = bytes.len().saturating_sub(2);
	let mut i = 0usize;
	while i < end {
		match bytes[i] | 0x20 {
			b's' if (bytes[i + 1] | 0x20) == b'k' && bytes[i + 2] == b'-' => return true,
			b'g'
				if i + 3 < bytes.len()
					&& (bytes[i + 1] | 0x20) == b'h'
					&& matches!(bytes[i + 2] | 0x20, b'o' | b'p' | b'u' | b's' | b'r')
					&& bytes[i + 3] == b'_' =>
			{
				return true;
			},
			b'a'
				if i + 3 < bytes.len()
					&& (bytes[i + 1] | 0x20) == b'k'
					&& (bytes[i + 2] | 0x20) == b'i'
					&& (bytes[i + 3] | 0x20) == b'a' =>
			{
				return true;
			},
			b'b'
				if i + 6 < bytes.len()
					&& (bytes[i + 1] | 0x20) == b'e'
					&& (bytes[i + 2] | 0x20) == b'a'
					&& (bytes[i + 3] | 0x20) == b'r'
					&& (bytes[i + 4] | 0x20) == b'e'
					&& (bytes[i + 5] | 0x20) == b'r' =>
			{
				return true;
			},
			_ => {},
		}
		i += 1;
	}
	false
}

fn secret_regex() -> &'static Regex {
	static RE: OnceLock<Regex> = OnceLock::new();
	RE.get_or_init(|| {
		Regex::new(
			r"(?i)(?:^|[^a-z])(sk-[A-Za-z0-9_-]{12,}|gh[opusr]_[A-Za-z0-9]{12,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+)",
		)
		.expect("valid secret regex")
	})
}

fn url_regex() -> &'static Regex {
	static RE: OnceLock<Regex> = OnceLock::new();
	RE.get_or_init(|| Regex::new(r"(?i)https?://").expect("valid url regex"))
}

fn unicode_marks_regex() -> &'static Regex {
	static RE: OnceLock<Regex> = OnceLock::new();
	RE.get_or_init(|| Regex::new(r"\p{M}+").expect("valid unicode marks regex"))
}

// =============================================================================
// Zero-DOM flat JSON arena (reusable scratch stacks -> zero per-object allocs)
// =============================================================================

#[derive(Clone, Copy)]
struct StrSpan {
	quote_start: u32,
	quote_end:   u32,
	has_escape:  bool,
}

#[derive(Clone, Copy)]
enum Node {
	Null,
	Bool(bool),
	Number { start: u32, end: u32 },
	String(StrSpan),
	Array { start: u32, len: u32 },
	Object { start: u32, len: u32 },
}

#[derive(Clone, Copy)]
struct Field {
	key: StrSpan,
	val: u32,
}

struct JsonArena<'a> {
	src:    &'a str,
	bytes:  &'a [u8],
	nodes:  Vec<Node>,
	elems:  Vec<u32>,
	fields: Vec<Field>,
}

struct ParseScratch {
	elems:  Vec<u32>,
	fields: Vec<Field>,
}

impl<'a> JsonArena<'a> {
	fn parse(src: &'a str) -> Result<(Self, u32), &'static str> {
		let bytes = src.as_bytes();
		let est_nodes = (bytes.len() / 16).max(64);
		let mut arena = Self {
			src,
			bytes,
			nodes: Vec::with_capacity(est_nodes),
			elems: Vec::with_capacity(est_nodes / 2),
			fields: Vec::with_capacity(est_nodes / 2),
		};
		let mut scratch =
			ParseScratch { elems: Vec::with_capacity(4096), fields: Vec::with_capacity(256) };
		let mut pos = 0usize;
		let root = arena.parse_value(&mut pos, 0, &mut scratch)?;
		arena.skip_ws(&mut pos);
		if pos != bytes.len() {
			return Err("trailing_json_bytes");
		}
		Ok((arena, root))
	}

	#[inline]
	const fn skip_ws(&self, pos: &mut usize) {
		let b = self.bytes;
		let mut i = *pos;
		while i < b.len() {
			match b[i] {
				b' ' | b'\n' | b'\r' | b'\t' => i += 1,
				_ => break,
			}
		}
		*pos = i;
	}

	#[inline]
	fn parse_string_span(&self, pos: &mut usize) -> Result<StrSpan, &'static str> {
		let b = self.bytes;
		let start = *pos;
		if start >= b.len() || b[start] != b'"' {
			return Err("expected_string");
		}
		let mut i = start + 1;
		let mut has_escape = false;
		while i < b.len() {
			let ch = b[i];
			if ch == b'"' {
				let end = i + 1;
				*pos = end;
				return Ok(StrSpan {
					quote_start: u32::try_from(start).map_err(|_| "json_too_large")?,
					quote_end: u32::try_from(end).map_err(|_| "json_too_large")?,
					has_escape,
				});
			}
			if ch == b'\\' {
				has_escape = true;
				i += 2;
				if i > b.len() {
					return Err("unterminated_escape");
				}
				continue;
			}
			if ch < 0x20 {
				return Err("unescaped_control_char");
			}
			i += 1;
		}
		Err("unterminated_string")
	}

	fn parse_value(
		&mut self,
		pos: &mut usize,
		depth: u32,
		scratch: &mut ParseScratch,
	) -> Result<u32, &'static str> {
		if depth > 64 {
			return Err("json_depth_exceeded");
		}
		self.skip_ws(pos);
		let b = self.bytes;
		if *pos >= b.len() {
			return Err("unexpected_eof");
		}
		let node = match b[*pos] {
			b'{' => {
				*pos += 1;
				self.skip_ws(pos);
				let field_base = scratch.fields.len();
				if *pos < b.len() && b[*pos] == b'}' {
					*pos += 1;
				} else {
					loop {
						self.skip_ws(pos);
						let key = self.parse_string_span(pos)?;
						self.skip_ws(pos);
						if *pos >= b.len() || b[*pos] != b':' {
							return Err("expected_colon");
						}
						*pos += 1;
						let val = self.parse_value(pos, depth + 1, scratch)?;
						scratch.fields.push(Field { key, val });
						self.skip_ws(pos);
						if *pos >= b.len() {
							return Err("unterminated_object");
						}
						match b[*pos] {
							b',' => *pos += 1,
							b'}' => {
								*pos += 1;
								break;
							},
							_ => return Err("expected_comma_or_rbrace"),
						}
					}
				}
				let start = u32::try_from(self.fields.len()).map_err(|_| "json_too_large")?;
				let len =
					u32::try_from(scratch.fields.len() - field_base).map_err(|_| "json_too_large")?;
				self.fields.extend_from_slice(&scratch.fields[field_base..]);
				scratch.fields.truncate(field_base);
				Node::Object { start, len }
			},
			b'[' => {
				*pos += 1;
				self.skip_ws(pos);
				let elem_base = scratch.elems.len();
				if *pos < b.len() && b[*pos] == b']' {
					*pos += 1;
				} else {
					loop {
						let elem = self.parse_value(pos, depth + 1, scratch)?;
						scratch.elems.push(elem);
						self.skip_ws(pos);
						if *pos >= b.len() {
							return Err("unterminated_array");
						}
						match b[*pos] {
							b',' => *pos += 1,
							b']' => {
								*pos += 1;
								break;
							},
							_ => return Err("expected_comma_or_rbracket"),
						}
					}
				}
				let start = u32::try_from(self.elems.len()).map_err(|_| "json_too_large")?;
				let len =
					u32::try_from(scratch.elems.len() - elem_base).map_err(|_| "json_too_large")?;
				self.elems.extend_from_slice(&scratch.elems[elem_base..]);
				scratch.elems.truncate(elem_base);
				Node::Array { start, len }
			},
			b'"' => Node::String(self.parse_string_span(pos)?),
			b't' => {
				if b.get(*pos..*pos + 4) != Some(b"true") {
					return Err("invalid_true");
				}
				*pos += 4;
				Node::Bool(true)
			},
			b'f' => {
				if b.get(*pos..*pos + 5) != Some(b"false") {
					return Err("invalid_false");
				}
				*pos += 5;
				Node::Bool(false)
			},
			b'n' => {
				if b.get(*pos..*pos + 4) != Some(b"null") {
					return Err("invalid_null");
				}
				*pos += 4;
				Node::Null
			},
			b'-' | b'0'..=b'9' => {
				let start = *pos;
				if b[*pos] == b'-' {
					*pos += 1;
				}
				if *pos >= b.len() {
					return Err("invalid_number");
				}
				if b[*pos] == b'0' {
					*pos += 1;
				} else if b[*pos].is_ascii_digit() {
					while *pos < b.len() && b[*pos].is_ascii_digit() {
						*pos += 1;
					}
				} else {
					return Err("invalid_number");
				}
				if *pos < b.len() && b[*pos] == b'.' {
					*pos += 1;
					if *pos >= b.len() || !b[*pos].is_ascii_digit() {
						return Err("invalid_number");
					}
					while *pos < b.len() && b[*pos].is_ascii_digit() {
						*pos += 1;
					}
				}
				if *pos < b.len() && (b[*pos] == b'e' || b[*pos] == b'E') {
					*pos += 1;
					if *pos < b.len() && (b[*pos] == b'+' || b[*pos] == b'-') {
						*pos += 1;
					}
					if *pos >= b.len() || !b[*pos].is_ascii_digit() {
						return Err("invalid_number");
					}
					while *pos < b.len() && b[*pos].is_ascii_digit() {
						*pos += 1;
					}
				}
				Node::Number {
					start: u32::try_from(start).map_err(|_| "json_too_large")?,
					end:   u32::try_from(*pos).map_err(|_| "json_too_large")?,
				}
			},
			_ => return Err("unexpected_token"),
		};
		let idx = u32::try_from(self.nodes.len()).map_err(|_| "json_too_large")?;
		self.nodes.push(node);
		Ok(idx)
	}

	#[inline]
	fn raw_quoted(&self, span: StrSpan) -> &'a str {
		&self.src[span.quote_start as usize..span.quote_end as usize]
	}

	#[inline]
	fn decode_str(&self, span: StrSpan) -> Result<Cow<'a, str>, &'static str> {
		if !span.has_escape {
			return Ok(Cow::Borrowed(
				&self.src[(span.quote_start as usize + 1)..(span.quote_end as usize - 1)],
			));
		}
		serde_json::from_str::<String>(self.raw_quoted(span))
			.map(Cow::Owned)
			.map_err(|_| "invalid_string_escape")
	}

	#[inline]
	fn node_str(&self, idx: u32) -> Result<Cow<'a, str>, &'static str> {
		match self.nodes[idx as usize] {
			Node::String(span) => self.decode_str(span),
			_ => Err("expected_string_node"),
		}
	}

	#[inline]
	fn node_u64(&self, idx: u32) -> Result<u64, &'static str> {
		match self.nodes[idx as usize] {
			Node::Number { start, end } => self.src[start as usize..end as usize]
				.parse::<u64>()
				.map_err(|_| "expected_u64"),
			_ => Err("expected_number_node"),
		}
	}

	#[inline]
	fn node_array(&self, idx: u32) -> Result<&[u32], &'static str> {
		match self.nodes[idx as usize] {
			Node::Array { start, len } => {
				Ok(&self.elems[start as usize..(start as usize + len as usize)])
			},
			_ => Err("expected_array_node"),
		}
	}

	#[inline]
	fn node_object(&self, idx: u32) -> Result<&[Field], &'static str> {
		match self.nodes[idx as usize] {
			Node::Object { start, len } => {
				Ok(&self.fields[start as usize..(start as usize + len as usize)])
			},
			_ => Err("expected_object_node"),
		}
	}

	fn obj_get(&self, idx: u32, target: &str) -> Result<Option<u32>, &'static str> {
		let fields = self.node_object(idx)?;
		for f in fields {
			if !f.key.has_escape {
				let raw = &self.src[(f.key.quote_start as usize + 1)..(f.key.quote_end as usize - 1)];
				if raw == target {
					return Ok(Some(f.val));
				}
			} else if self.decode_str(f.key)?.as_ref() == target {
				return Ok(Some(f.val));
			}
		}
		Ok(None)
	}
}

// =============================================================================
// Canonical JSON streaming writer (bytes + SHA-256 or String)
// =============================================================================

trait ByteSink {
	fn push_bytes(&mut self, data: &[u8]);
	fn push_byte(&mut self, b: u8) {
		self.push_bytes(&[b]);
	}
}

struct Sha256Sink {
	hasher: Sha256,
	buf:    [u8; 8192],
	used:   usize,
	total:  usize,
}

impl Sha256Sink {
	fn new() -> Self {
		Self { hasher: Sha256::new(), buf: [0u8; 8192], used: 0, total: 0 }
	}

	fn finish(mut self) -> (usize, String) {
		if self.used > 0 {
			self.hasher.update(&self.buf[..self.used]);
		}
		let digest = self.hasher.finalize();
		let mut hex = String::with_capacity(64);
		for b in digest {
			let _ = write!(hex, "{b:02x}");
		}
		(self.total, hex)
	}
}

impl ByteSink for Sha256Sink {
	#[inline]
	fn push_bytes(&mut self, data: &[u8]) {
		self.total += data.len();
		if self.used + data.len() <= self.buf.len() {
			self.buf[self.used..self.used + data.len()].copy_from_slice(data);
			self.used += data.len();
			return;
		}
		if self.used > 0 {
			self.hasher.update(&self.buf[..self.used]);
			self.used = 0;
		}
		if data.len() >= self.buf.len() {
			self.hasher.update(data);
		} else {
			self.buf[..data.len()].copy_from_slice(data);
			self.used = data.len();
		}
	}

	#[inline]
	fn push_byte(&mut self, b: u8) {
		self.total += 1;
		if self.used == self.buf.len() {
			self.hasher.update(self.buf);
			self.used = 0;
		}
		self.buf[self.used] = b;
		self.used += 1;
	}
}

struct VecSink(Vec<u8>);

impl ByteSink for VecSink {
	#[inline]
	fn push_bytes(&mut self, data: &[u8]) {
		self.0.extend_from_slice(data);
	}

	#[inline]
	fn push_byte(&mut self, b: u8) {
		self.0.push(b);
	}
}

#[inline]
fn cmp_utf16(a: &str, b: &str) -> Ordering {
	if a.is_ascii() && b.is_ascii() {
		return a.as_bytes().cmp(b.as_bytes());
	}
	a.encode_utf16().cmp(b.encode_utf16())
}

fn write_escaped_json_string<S: ByteSink>(sink: &mut S, s: &str) {
	sink.push_byte(b'"');
	let bytes = s.as_bytes();
	let mut start = 0usize;
	for (i, &b) in bytes.iter().enumerate() {
		if b >= 0x20 && b != b'"' && b != b'\\' {
			continue;
		}
		if start < i {
			sink.push_bytes(&bytes[start..i]);
		}
		match b {
			b'"' => sink.push_bytes(b"\\\""),
			b'\\' => sink.push_bytes(b"\\\\"),
			0x08 => sink.push_bytes(b"\\b"),
			0x0c => sink.push_bytes(b"\\f"),
			b'\n' => sink.push_bytes(b"\\n"),
			b'\r' => sink.push_bytes(b"\\r"),
			b'\t' => sink.push_bytes(b"\\t"),
			_ => {
				let mut tmp = [0u8; 6];
				let hex = b"0123456789abcdef";
				tmp[0] = b'\\';
				tmp[1] = b'u';
				tmp[2] = b'0';
				tmp[3] = b'0';
				tmp[4] = hex[(b >> 4) as usize];
				tmp[5] = hex[(b & 0x0f) as usize];
				sink.push_bytes(&tmp);
			},
		}
		start = i + 1;
	}
	if start < bytes.len() {
		sink.push_bytes(&bytes[start..]);
	}
	sink.push_byte(b'"');
}

#[inline]
fn write_canonical_str_span<S: ByteSink>(
	arena: &JsonArena<'_>,
	span: StrSpan,
	sink: &mut S,
) -> Result<(), &'static str> {
	if !span.has_escape {
		sink.push_bytes(&arena.bytes[span.quote_start as usize..span.quote_end as usize]);
		return Ok(());
	}
	let decoded = arena.decode_str(span)?;
	write_escaped_json_string(sink, &decoded);
	Ok(())
}

#[inline]
fn write_canonical_number<S: ByteSink>(raw: &str, sink: &mut S) -> Result<(), &'static str> {
	let bytes = raw.as_bytes();
	let mut is_plain_int = bytes.len() <= 15 && raw != "-0";
	if is_plain_int {
		for &b in bytes {
			if b == b'.' || b == b'e' || b == b'E' {
				is_plain_int = false;
				break;
			}
		}
	}
	if is_plain_int {
		sink.push_bytes(bytes);
		return Ok(());
	}
	let f = raw.parse::<f64>().map_err(|_| "invalid_float")?;
	if !f.is_finite() {
		return Err("non_finite_number");
	}
	if f == 0.0 {
		sink.push_byte(b'0');
		return Ok(());
	}
	if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
		let mut buf = String::with_capacity(24);
		#[allow(clippy::cast_possible_truncation, reason = "checked fract() == 0.0 and |f| < 2^53")]
		let _ = write!(buf, "{}", f as i64);
		sink.push_bytes(buf.as_bytes());
		return Ok(());
	}
	let abs = f.abs();
	if !(1e-6..1e21).contains(&abs) {
		return Err("unsupported_float_range");
	}
	let mut buf = String::with_capacity(32);
	let _ = write!(buf, "{f}");
	sink.push_bytes(buf.as_bytes());
	Ok(())
}

fn emit_canonical_node<'a, S: ByteSink>(
	arena: &JsonArena<'a>,
	idx: u32,
	sink: &mut S,
	entry_stack: &mut Vec<(Cow<'a, str>, StrSpan, u32)>,
) -> Result<(), &'static str> {
	match arena.nodes[idx as usize] {
		Node::Null => sink.push_bytes(b"null"),
		Node::Bool(true) => sink.push_bytes(b"true"),
		Node::Bool(false) => sink.push_bytes(b"false"),
		Node::Number { start, end } => {
			write_canonical_number(&arena.src[start as usize..end as usize], sink)?;
		},
		Node::String(span) => write_canonical_str_span(arena, span, sink)?,
		Node::Array { start, len } => {
			sink.push_byte(b'[');
			let elems = &arena.elems[start as usize..(start as usize + len as usize)];
			for (i, &elem) in elems.iter().enumerate() {
				if i > 0 {
					sink.push_byte(b',');
				}
				emit_canonical_node(arena, elem, sink, entry_stack)?;
			}
			sink.push_byte(b']');
		},
		Node::Object { start, len } => {
			sink.push_byte(b'{');
			let fields = &arena.fields[start as usize..(start as usize + len as usize)];
			if fields.len() <= 1 {
				if let Some(f) = fields.first() {
					write_canonical_str_span(arena, f.key, sink)?;
					sink.push_byte(b':');
					emit_canonical_node(arena, f.val, sink, entry_stack)?;
				}
				sink.push_byte(b'}');
				return Ok(());
			}
			let base = entry_stack.len();
			let mut already_sorted = true;
			for (i, f) in fields.iter().enumerate() {
				let key = arena.decode_str(f.key)?;
				if i > 0 && already_sorted {
					match cmp_utf16(&entry_stack[base + i - 1].0, &key) {
						Ordering::Less => {},
						Ordering::Equal => {
							entry_stack.truncate(base);
							return Err("duplicate_object_key");
						},
						Ordering::Greater => already_sorted = false,
					}
				}
				entry_stack.push((key, f.key, f.val));
			}
			let slice = &mut entry_stack[base..];
			if !already_sorted {
				slice.sort_by(|a, b| cmp_utf16(&a.0, &b.0));
				for w in slice.windows(2) {
					if w[0].0 == w[1].0 {
						entry_stack.truncate(base);
						return Err("duplicate_object_key");
					}
				}
			}
			let count = entry_stack.len() - base;
			for i in 0..count {
				if i > 0 {
					sink.push_byte(b',');
				}
				let (_, key_span, val_idx) = entry_stack[base + i];
				write_canonical_str_span(arena, key_span, sink)?;
				sink.push_byte(b':');
				emit_canonical_node(arena, val_idx, sink, entry_stack)?;
			}
			entry_stack.truncate(base);
			sink.push_byte(b'}');
		},
	}
	Ok(())
}

fn canonical_len_and_sha256<'a>(
	arena: &JsonArena<'a>,
	idx: u32,
	entry_stack: &mut Vec<(Cow<'a, str>, StrSpan, u32)>,
) -> Result<(usize, String), &'static str> {
	let mut sink = Sha256Sink::new();
	emit_canonical_node(arena, idx, &mut sink, entry_stack)?;
	Ok(sink.finish())
}

fn canonical_string<'a>(
	arena: &JsonArena<'a>,
	idx: u32,
	entry_stack: &mut Vec<(Cow<'a, str>, StrSpan, u32)>,
) -> Result<String, &'static str> {
	let mut sink = VecSink(Vec::with_capacity(1024));
	emit_canonical_node(arena, idx, &mut sink, entry_stack)?;
	String::from_utf8(sink.0).map_err(|_| "invalid_utf8")
}

// =============================================================================
// Safety & Identity policies
// =============================================================================

fn assert_safe_node(arena: &JsonArena<'_>, idx: u32) -> Result<(), &'static str> {
	assert_safe_node_with_secret_exemption(arena, idx, None)
}

fn assert_safe_node_with_secret_exemption(
	arena: &JsonArena<'_>,
	idx: u32,
	secret_exempt_idx: Option<u32>,
) -> Result<(), &'static str> {
	match arena.nodes[idx as usize] {
		Node::String(span) => {
			let s = arena.decode_str(span)?;
			let s_ref = s.as_ref();
			if s_ref.contains("://") && url_regex().is_match(s_ref) && s_ref != SOURCE_REPOSITORY {
				return Err("unsafe_url");
			}
			if Some(idx) != secret_exempt_idx
				&& may_contain_secret(s_ref.as_bytes())
				&& secret_regex().is_match(s_ref)
			{
				return Err("unsafe_secret");
			}
			Ok(())
		},
		Node::Array { start, len } => {
			let elems = &arena.elems[start as usize..(start as usize + len as usize)];
			for &elem in elems {
				assert_safe_node_with_secret_exemption(arena, elem, secret_exempt_idx)?;
			}
			Ok(())
		},
		Node::Object { start, len } => {
			let fields = &arena.fields[start as usize..(start as usize + len as usize)];
			for f in fields {
				let key = arena.decode_str(f.key)?;
				if is_unsafe_field_name(&key) {
					return Err("unsafe_field");
				}
				assert_safe_node_with_secret_exemption(arena, f.val, secret_exempt_idx)?;
			}
			Ok(())
		},
		Node::Null | Node::Bool(_) | Node::Number { .. } => Ok(()),
	}
}

/// A manifest's own Ed25519 signature is random base64 that can resemble a
/// secret by chance. Skip the secret pattern only for the exact
/// `$.signature.value` node of the manifest being scanned; every other string,
/// including `signature.keyId` and all signed content, keeps the pattern.
fn assert_safe_manifest(arena: &JsonArena<'_>, manifest: u32) -> Result<(), &'static str> {
	let secret_exempt_idx = arena
		.obj_get(manifest, "signature")
		.ok()
		.flatten()
		.and_then(|signature| arena.obj_get(signature, "value").ok().flatten());
	assert_safe_node_with_secret_exemption(arena, manifest, secret_exempt_idx)
}

fn identity_skeleton(value: &str) -> Cow<'_, str> {
	if value.is_ascii() {
		if value.bytes().all(|b| !b.is_ascii_uppercase()) {
			return Cow::Borrowed(value);
		}
		return Cow::Owned(value.to_ascii_lowercase());
	}
	let decomposed: String = value.nfkd().collect();
	let stripped = unicode_marks_regex().replace_all(&decomposed, "");
	let lowered = stripped.to_lowercase();
	let mut out = String::with_capacity(lowered.len());
	for ch in lowered.chars() {
		let mapped = match ch {
			'а' | 'α' => 'a',
			'е' | 'ε' => 'e',
			'о' | 'ο' => 'o',
			'р' | 'ρ' => 'p',
			'с' => 'c',
			'х' | 'χ' => 'x',
			'у' | 'υ' => 'y',
			'і' | 'ι' => 'i',
			'ј' => 'j',
			'к' | 'κ' => 'k',
			'м' => 'm',
			'т' | 'τ' => 't',
			'в' | 'β' => 'b',
			'н' => 'h',
			'ν' => 'v',
			_ => ch,
		};
		out.push(mapped);
	}
	Cow::Owned(out)
}

fn assert_unique_names<'a, I>(values: I, capacity: usize) -> Result<(), &'static str>
where
	I: IntoIterator<Item = Cow<'a, str>>,
{
	let mut exact: HashSet<Cow<'a, str>> = HashSet::with_capacity(capacity);
	let mut folded: HashMap<String, Cow<'a, str>> = HashMap::with_capacity(capacity);
	for val in values {
		let val_str = val.as_ref();
		if exact.contains(val_str) {
			return Err("duplicate_identity");
		}
		let skel = identity_skeleton(val_str);
		if let Some(prev) = folded.get(skel.as_ref())
			&& prev.as_ref() != val_str
		{
			return Err("confusable_identity");
		}
		let lower: Cow<'_, str> = if val_str.is_ascii() {
			Cow::Borrowed(skel.as_ref())
		} else {
			Cow::Owned(val_str.to_lowercase())
		};
		if RESERVED_IDENTITY_PREFIXES
			.iter()
			.any(|prefix| lower.starts_with(prefix))
		{
			return Err("reserved_identity");
		}
		let skel_owned = skel.into_owned();
		folded.insert(skel_owned, val.clone());
		exact.insert(val);
	}
	Ok(())
}

fn profile_id<'a>(arena: &JsonArena<'a>, idx: u32) -> Result<Cow<'a, str>, &'static str> {
	let id_node = arena.obj_get(idx, "id")?.ok_or("invalid_profile_id")?;
	arena.node_str(id_node)
}

fn preset_provider_and_id<'a>(
	arena: &JsonArena<'a>,
	idx: u32,
) -> Result<(Cow<'a, str>, Cow<'a, str>), &'static str> {
	let provider_node = arena
		.obj_get(idx, "provider")?
		.ok_or("invalid_preset_provider")?;
	let id_node = arena.obj_get(idx, "id")?.ok_or("invalid_preset_id")?;
	Ok((arena.node_str(provider_node)?, arena.node_str(id_node)?))
}

fn assert_profiles_identity_policy(
	arena: &JsonArena<'_>,
	profiles: &[u32],
	dynamic_providers: &[u32],
) -> Result<(), &'static str> {
	let mut ids = Vec::with_capacity(profiles.len());
	for &p in profiles {
		ids.push(profile_id(arena, p)?);
	}
	assert_unique_names(ids, profiles.len())?;

	let mut dyn_ids = Vec::with_capacity(dynamic_providers.len());
	for &d in dynamic_providers {
		dyn_ids.push(arena.node_str(d)?);
	}
	assert_unique_names(dyn_ids, dynamic_providers.len())
}

fn assert_presets_identity_policy(
	arena: &JsonArena<'_>,
	presets: &[u32],
) -> Result<(), &'static str> {
	let mut selectors = Vec::with_capacity(presets.len());
	for &preset in presets {
		let (provider, id) = preset_provider_and_id(arena, preset)?;
		let mut sel = String::with_capacity(provider.len() + 1 + id.len());
		sel.push_str(&provider);
		sel.push('/');
		sel.push_str(&id);
		selectors.push(Cow::Owned(sel));
	}
	assert_unique_names(selectors, presets.len())
}

fn selector_references_preset(
	selector: &str,
	exact: &HashSet<String>,
	bare: &HashSet<Cow<'_, str>>,
	dynamic: &HashSet<Cow<'_, str>>,
) -> bool {
	let check_identity = |identity: &str| -> bool {
		if exact.contains(identity) || bare.contains(identity) {
			return true;
		}
		if let Some(slash) = identity.find('/') {
			return dynamic.contains(&identity[..slash]);
		}
		false
	};
	if check_identity(selector) {
		return true;
	}
	if let Some(colon) = selector.rfind(':') {
		let suffix = &selector[colon + 1..];
		if THINKING_SUFFIXES.contains(&suffix) {
			return check_identity(&selector[..colon]);
		}
	}
	false
}

fn assert_profile_preset_references(
	arena: &JsonArena<'_>,
	profiles: &[u32],
	presets: &[u32],
	dynamic_providers: &[u32],
) -> Result<(), &'static str> {
	let mut exact: HashSet<String> = HashSet::with_capacity(presets.len());
	let mut bare: HashSet<Cow<'_, str>> = HashSet::with_capacity(presets.len());
	for &preset in presets {
		let (provider, id) = preset_provider_and_id(arena, preset)?;
		let mut key = String::with_capacity(provider.len() + 1 + id.len());
		key.push_str(&provider);
		key.push('/');
		key.push_str(&id);
		exact.insert(key);
		bare.insert(id);
	}
	let mut dynamic: HashSet<Cow<'_, str>> = HashSet::with_capacity(dynamic_providers.len());
	for &d in dynamic_providers {
		dynamic.insert(arena.node_str(d)?);
	}
	for &profile in profiles {
		let bindings_node = arena
			.obj_get(profile, "roleBindings")?
			.ok_or("invalid_role_bindings")?;
		let bindings = arena.node_object(bindings_node)?;
		for f in bindings {
			match arena.nodes[f.val as usize] {
				Node::String(span) => {
					let sel = arena.decode_str(span)?;
					if !selector_references_preset(&sel, &exact, &bare, &dynamic) {
						return Err("unknown_model_alias");
					}
				},
				Node::Array { start, len } => {
					let items = &arena.elems[start as usize..(start as usize + len as usize)];
					for &item in items {
						let sel = arena.node_str(item)?;
						if !selector_references_preset(&sel, &exact, &bare, &dynamic) {
							return Err("unknown_model_alias");
						}
					}
				},
				_ => return Err("invalid_binding"),
			}
		}
	}
	Ok(())
}

// =============================================================================
// Generation verifier
// =============================================================================

struct Descriptor<'a> {
	path:   Cow<'a, str>,
	sha256: Cow<'a, str>,
	bytes:  usize,
	count:  usize,
}

fn parse_descriptor<'a>(arena: &JsonArena<'a>, idx: u32) -> Result<Descriptor<'a>, &'static str> {
	let path = arena.node_str(
		arena
			.obj_get(idx, "path")?
			.ok_or("invalid_descriptor_path")?,
	)?;
	let sha256 = arena.node_str(
		arena
			.obj_get(idx, "sha256")?
			.ok_or("invalid_descriptor_sha")?,
	)?;
	let bytes_u64 = arena.node_u64(
		arena
			.obj_get(idx, "bytes")?
			.ok_or("invalid_descriptor_bytes")?,
	)?;
	let count_u64 = arena.node_u64(
		arena
			.obj_get(idx, "count")?
			.ok_or("invalid_descriptor_count")?,
	)?;
	let bytes = usize::try_from(bytes_u64).map_err(|_| "invalid_descriptor_bytes")?;
	let count = usize::try_from(count_u64).map_err(|_| "invalid_descriptor_count")?;
	Ok(Descriptor { path, sha256, bytes, count })
}

fn verify_one_generation(
	arena: &JsonArena<'_>,
	gen_idx: u32,
) -> NativeRegistryGenerationVerification {
	let mut entry_stack = Vec::with_capacity(128);
	match verify_one_generation_inner(arena, gen_idx, &mut entry_stack) {
		Ok(manifest_signed_canonical_json) => NativeRegistryGenerationVerification {
			ok: true,
			reason: None,
			manifest_signed_canonical_json: Some(manifest_signed_canonical_json),
		},
		Err(reason) => NativeRegistryGenerationVerification {
			ok: false,
			reason: Some(reason.to_owned()),
			manifest_signed_canonical_json: None,
		},
	}
}

fn verify_one_generation_inner<'a>(
	arena: &JsonArena<'a>,
	gen_idx: u32,
	entry_stack: &mut Vec<(Cow<'a, str>, StrSpan, u32)>,
) -> Result<String, &'static str> {
	let manifest = arena
		.obj_get(gen_idx, "manifest")?
		.ok_or("missing_manifest")?;
	let snapshot = arena
		.obj_get(gen_idx, "snapshot")?
		.ok_or("missing_snapshot")?;
	let profiles = arena
		.obj_get(gen_idx, "profiles")?
		.ok_or("missing_profiles")?;
	let presets = arena
		.obj_get(gen_idx, "presets")?
		.ok_or("missing_presets")?;
	let manifest_sha256 = arena.node_str(
		arena
			.obj_get(gen_idx, "manifestSha256")?
			.ok_or("missing_manifest_sha256")?,
	)?;
	let retained_profiles = arena.node_array(
		arena
			.obj_get(gen_idx, "retainedProfiles")?
			.ok_or("missing_retained_profiles")?,
	)?;
	let retained_presets = arena.node_array(
		arena
			.obj_get(gen_idx, "retainedPresets")?
			.ok_or("missing_retained_presets")?,
	)?;
	let retained_dynamic = arena.node_array(
		arena
			.obj_get(gen_idx, "retainedDynamicProviders")?
			.ok_or("missing_retained_dynamic_providers")?,
	)?;

	assert_safe_manifest(arena, manifest)?;

	let signed = arena.obj_get(manifest, "signed")?.ok_or("missing_signed")?;
	let revision = arena.node_str(
		arena
			.obj_get(signed, "revision")?
			.ok_or("missing_revision")?,
	)?;
	let registry_revision = arena.node_u64(
		arena
			.obj_get(signed, "registryRevision")?
			.ok_or("missing_registry_revision")?,
	)?;
	let snapshot_desc = parse_descriptor(
		arena,
		arena
			.obj_get(signed, "snapshot")?
			.ok_or("missing_snapshot_desc")?,
	)?;
	let contents_node = arena
		.obj_get(signed, "contents")?
		.ok_or("missing_contents")?;
	let profiles_desc = parse_descriptor(
		arena,
		arena
			.obj_get(contents_node, "profiles")?
			.ok_or("missing_profiles_desc")?,
	)?;
	let presets_desc = parse_descriptor(
		arena,
		arena
			.obj_get(contents_node, "presets")?
			.ok_or("missing_presets_desc")?,
	)?;

	// Manifest descriptor revision bindings.
	let expected_prefix = format!("revisions/{revision}/");
	for desc in [&snapshot_desc, &profiles_desc, &presets_desc] {
		if !desc.path.starts_with(&expected_prefix) {
			return Err("descriptor_revision_mismatch");
		}
	}

	// Snapshot canonical descriptor + safety + bindings.
	let (snap_len, snap_sha) = canonical_len_and_sha256(arena, snapshot, entry_stack)?;
	if snap_len != snapshot_desc.bytes || snap_sha != snapshot_desc.sha256.as_ref() {
		return Err("snapshot_descriptor_mismatch");
	}
	assert_safe_node(arena, snapshot)?;
	let snap_reg_rev = arena.node_u64(
		arena
			.obj_get(snapshot, "registryRevision")?
			.ok_or("snapshot_revision_mismatch")?,
	)?;
	let snap_rev = arena.node_str(
		arena
			.obj_get(snapshot, "revision")?
			.ok_or("snapshot_revision_mismatch")?,
	)?;
	if snap_reg_rev != registry_revision || snap_rev.as_ref() != revision.as_ref() {
		return Err("snapshot_revision_mismatch");
	}
	for field in ["compatibility", "provenance", "contents"] {
		let snap_field = arena
			.obj_get(snapshot, field)?
			.ok_or("snapshot_binding_missing")?;
		let manifest_field = arena
			.obj_get(signed, field)?
			.ok_or("manifest_binding_missing")?;
		if canonical_string(arena, snap_field, entry_stack)?
			!= canonical_string(arena, manifest_field, entry_stack)?
		{
			return Err("snapshot_binding_mismatch");
		}
	}

	// Profiles canonical descriptor + safety + identity policy + counts.
	let (prof_len, prof_sha) = canonical_len_and_sha256(arena, profiles, entry_stack)?;
	if prof_len != profiles_desc.bytes || prof_sha != profiles_desc.sha256.as_ref() {
		return Err("profiles_descriptor_mismatch");
	}
	assert_safe_node(arena, profiles)?;
	let prof_list = arena.node_array(
		arena
			.obj_get(profiles, "profiles")?
			.ok_or("invalid_profiles_list")?,
	)?;
	let prof_dynamic = arena.node_array(
		arena
			.obj_get(profiles, "dynamicProviders")?
			.ok_or("invalid_dynamic_providers")?,
	)?;
	assert_profiles_identity_policy(arena, prof_list, prof_dynamic)?;
	let prof_rev = arena.node_str(
		arena
			.obj_get(profiles, "revision")?
			.ok_or("profiles_identity_mismatch")?,
	)?;
	if prof_rev.as_ref() != revision.as_ref() || prof_list.len() != profiles_desc.count {
		return Err("profiles_identity_mismatch");
	}

	// Presets canonical descriptor + safety + identity policy + counts.
	let (pres_len, pres_sha) = canonical_len_and_sha256(arena, presets, entry_stack)?;
	if pres_len != presets_desc.bytes || pres_sha != presets_desc.sha256.as_ref() {
		return Err("presets_descriptor_mismatch");
	}
	assert_safe_node(arena, presets)?;
	let pres_list = arena.node_array(
		arena
			.obj_get(presets, "presets")?
			.ok_or("invalid_presets_list")?,
	)?;
	assert_presets_identity_policy(arena, pres_list)?;
	let pres_rev = arena.node_str(
		arena
			.obj_get(presets, "revision")?
			.ok_or("presets_identity_mismatch")?,
	)?;
	if pres_rev.as_ref() != revision.as_ref() || pres_list.len() != presets_desc.count {
		return Err("presets_identity_mismatch");
	}

	assert_profile_preset_references(arena, prof_list, pres_list, prof_dynamic)?;

	// Manifest SHA-256 digest.
	let (_, actual_manifest_sha) = canonical_len_and_sha256(arena, manifest, entry_stack)?;
	if actual_manifest_sha != manifest_sha256.as_ref() {
		return Err("manifest_digest_mismatch");
	}

	// Retained items safety + effective identity & reference policies.
	for &item in retained_profiles {
		assert_safe_node(arena, item)?;
	}
	for &item in retained_presets {
		assert_safe_node(arena, item)?;
	}
	for &item in retained_dynamic {
		assert_safe_node(arena, item)?;
	}

	if !retained_profiles.is_empty() || !retained_presets.is_empty() || !retained_dynamic.is_empty()
	{
		let mut eff_profiles = Vec::with_capacity(retained_profiles.len() + prof_list.len());
		eff_profiles.extend_from_slice(retained_profiles);
		eff_profiles.extend_from_slice(prof_list);
		let mut eff_dynamic = Vec::with_capacity(retained_dynamic.len() + prof_dynamic.len());
		eff_dynamic.extend_from_slice(retained_dynamic);
		eff_dynamic.extend_from_slice(prof_dynamic);
		let mut eff_presets = Vec::with_capacity(retained_presets.len() + pres_list.len());
		eff_presets.extend_from_slice(retained_presets);
		eff_presets.extend_from_slice(pres_list);
		assert_profiles_identity_policy(arena, &eff_profiles, &eff_dynamic)?;
		assert_presets_identity_policy(arena, &eff_presets)?;
		assert_profile_preset_references(arena, &eff_profiles, &eff_presets, &eff_dynamic)?;
	}

	canonical_string(arena, signed, entry_stack)
}

/// Verify all `history` generations in a raw `state.json` UTF-8 buffer.
///
/// Returns per-generation structural/hash/safety/identity verification results
/// plus each generation's canonical `manifest.signed` JSON for Ed25519
/// verification against the caller's live `trustedKeys`.
#[napi]
pub fn verify_registry_state_bytes(bytes: Buffer) -> NativeRegistryStateVerification {
	let Ok(src) = std::str::from_utf8(&bytes) else {
		return NativeRegistryStateVerification { ok: false, generations: Vec::new() };
	};
	let Ok((arena, root)) = JsonArena::parse(src) else {
		return NativeRegistryStateVerification { ok: false, generations: Vec::new() };
	};
	let Ok(Some(history_idx)) = arena.obj_get(root, "history") else {
		return NativeRegistryStateVerification { ok: false, generations: Vec::new() };
	};
	let Ok(history) = arena.node_array(history_idx) else {
		return NativeRegistryStateVerification { ok: false, generations: Vec::new() };
	};
	let generations = if history.len() > 1 && !crate::rayon_pool_unavailable() {
		history
			.par_iter()
			.map(|&gen_idx| verify_one_generation(&arena, gen_idx))
			.collect()
	} else {
		history
			.iter()
			.map(|&gen_idx| verify_one_generation(&arena, gen_idx))
			.collect()
	};
	NativeRegistryStateVerification { ok: true, generations }
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn canonical_json_matches_utf16_key_order_and_exact_js_floats() {
		let src = r#"{"\ue000":1,"𐀀":2,"negativeZero":-0.0,"wholeFloat":15.0,"exactFloat":0.19999999999999998,"smallPrice":0.000003,"escaped":"a\"b\\c\n\t\u0001"}"#;
		let (arena, root) = JsonArena::parse(src).expect("parse");
		let mut stack = Vec::new();
		let out = canonical_string(&arena, root, &mut stack).expect("canonicalize");
		assert_eq!(
			out,
			"{\"escaped\":\"a\\\"b\\\\c\\n\\t\\u0001\",\"exactFloat\":0.19999999999999998,\"\
			 negativeZero\":0,\"smallPrice\":0.000003,\"wholeFloat\":15,\"𐀀\":2,\"\u{e000}\":1}"
		);
	}

	#[test]
	fn detects_homoglyphs_and_unsafe_content() {
		assert_eq!(identity_skeleton("anthropic/claude"), "anthropic/claude");
		assert_eq!(identity_skeleton("аnthropic/claude"), "anthropic/claude");
		let (a1, r1) = JsonArena::parse(r#"{"apiKey":"x"}"#).expect("parse");
		assert!(assert_safe_node(&a1, r1).is_err());
		let (a2, r2) = JsonArena::parse(r#"{"url":"https://evil.example/x"}"#).expect("parse");
		assert!(assert_safe_node(&a2, r2).is_err());
		let (a3, r3) =
			JsonArena::parse(r#"{"sourceRepository":"https://github.com/Yeachan-Heo/gajae-code"}"#)
				.expect("parse");
		assert!(assert_safe_node(&a3, r3).is_ok());
		let (a4, r4) = JsonArena::parse(r#"{"note":"Bearer secret-token"}"#).expect("parse");
		assert!(assert_safe_node(&a4, r4).is_err());
	}

	#[test]
	fn manifest_signature_value_only_skips_secret_pattern_at_exact_path() {
		let (ok, root) = JsonArena::parse(
			r#"{"signature":{"keyId":"test-key","value":"AKIA0123456789ABCDEF"},"signed":{}}"#,
		)
		.expect("parse");
		assert_eq!(assert_safe_manifest(&ok, root), Ok(()));

		for source in [
			r#"{"signature":{"keyId":"AKIA0123456789ABCDEF","value":"A"},"signed":{}}"#,
			r#"{"signature":{"value":"AKIA0123456789ABCDEF"},"signed":{"value":"AKIA0123456789ABCDEF"}}"#,
			r#"{"signature":{"value":"AKIA0123456789ABCDEF"},"signed":{"signature":{"value":"AKIA0123456789ABCDEF"}}}"#,
			r#"{"value":"AKIA0123456789ABCDEF"}"#,
		] {
			let (arena, root) = JsonArena::parse(source).expect("parse");
			assert_eq!(assert_safe_manifest(&arena, root), Err("unsafe_secret"));
		}
	}
}
