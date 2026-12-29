import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { sanitizeText } from "@gajae-code/utils";
import { LRUCache } from "lru-cache/raw";
import { Marked, marked, type Token, Tokenizer, type Tokens } from "marked";
import { hasSvgFence, isClosedSvgFence } from "../chat/svg-source";
import type { SymbolTheme } from "../symbols";
import { TERMINAL } from "../terminal-capabilities";
import type { Component } from "../tui";
import {
	annotateCopyOrigin,
	annotateCopyRow,
	applyBackgroundToLine,
	copyAnnotationsEnabled,
	getIndentation,
	padding,
	replaceCopyAnnotationSourceId,
	replaceTabs,
	type ViewportAnchorSpan,
	visibleWidth,
	wrapTextWithAnsi,
} from "../utils";

// Source text cannot supply renderer-owned decoration or wrap hints.
const copyHintNonce = crypto.randomUUID();
const COPY_CODE_ROW_PREFIX = `\x1b_AGJC_COPY_CODE:${copyHintNonce}:`;
const COPY_CODE_ROW_REGEX = new RegExp(COPY_CODE_ROW_PREFIX + String.raw`([a-z]+)\x1b\\`, "gu");
const copyCodeRow = (text: string): "open" | "content" | "close" | null => {
	const match = COPY_CODE_ROW_REGEX.exec(text);
	COPY_CODE_ROW_REGEX.lastIndex = 0;
	return match?.[1] === "open" || match?.[1] === "content" || match?.[1] === "close" ? match[1] : null;
};
const stripCopyCodeRow = (text: string): string => text.replace(COPY_CODE_ROW_REGEX, "");
const COPY_TABLE_RANGES_PREFIX = `\x1b_AGJC_COPY_TABLE:${copyHintNonce}:`;
const COPY_TABLE_RANGES_REGEX = new RegExp(COPY_TABLE_RANGES_PREFIX + String.raw`([^\x1b]*)\x1b\\`, "gu");
const copyTableRanges = (text: string): Array<[number, number]> | undefined => {
	const match = COPY_TABLE_RANGES_REGEX.exec(text);
	COPY_TABLE_RANGES_REGEX.lastIndex = 0;
	if (!match) return undefined;
	if (match[1] === "-") return [];
	if (!match[1]) return undefined;
	const ranges = match[1].split(",").map(pair => pair.split("-").map(Number));
	return ranges.every(range => range.length === 2 && Number.isSafeInteger(range[0]) && Number.isSafeInteger(range[1]))
		? (ranges as Array<[number, number]>)
		: undefined;
};
const stripCopyTableRanges = (text: string): string => text.replace(COPY_TABLE_RANGES_REGEX, "");

// A table row that continues the wrapped cells of the row above carries, per
// cell, the source text the soft wrap removed before that cell's fragment.
const COPY_TABLE_WRAP_PREFIX = `\x1b_AGJC_COPY_TABLE_WRAP:${copyHintNonce}:`;
const COPY_TABLE_WRAP_REGEX = new RegExp(COPY_TABLE_WRAP_PREFIX + String.raw`([^\x1b]*)\x1b\\`, "gu");
const copyTableWrap = (text: string): string[] | undefined => {
	const match = COPY_TABLE_WRAP_REGEX.exec(text);
	COPY_TABLE_WRAP_REGEX.lastIndex = 0;
	if (!match) return undefined;
	try {
		const gaps: unknown = JSON.parse(decodeURIComponent(match[1]!));
		return Array.isArray(gaps) && gaps.every(gap => typeof gap === "string") ? gaps : undefined;
	} catch {
		return undefined;
	}
};
const stripCopyTableWrap = (text: string): string => text.replace(COPY_TABLE_WRAP_REGEX, "");

const COPY_QUOTE_DEPTH_PREFIX = `\x1b_AGJC_COPY_QUOTE_DEPTH:${copyHintNonce}:`;
const COPY_QUOTE_DEPTH_REGEX = new RegExp(COPY_QUOTE_DEPTH_PREFIX + String.raw`(\d+)\x1b\\`, "gu");
const copyQuoteDepth = (text: string): number => {
	const match = COPY_QUOTE_DEPTH_REGEX.exec(text);
	COPY_QUOTE_DEPTH_REGEX.lastIndex = 0;
	return match ? Number(match[1]) : 0;
};
const stripCopyQuoteDepth = (text: string): string => text.replace(COPY_QUOTE_DEPTH_REGEX, "");

// Zero-width marker where a code or table row's own content begins. Its visible
// column on the final logical row measures every enclosing prefix (list indent,
// code indent) without each container having to report its width.
const COPY_ROW_START = `\x1b_AGJC_COPY_ROW_START:${copyHintNonce}\x1b\\`;
const copyRowStartColumn = (line: string): number => {
	const at = line.indexOf(COPY_ROW_START);
	return at < 0 ? 0 : visibleWidth(line.slice(0, at));
};

const COPY_QUOTE_CONTINUATION_PREFIX = `\x1b_AGJC_COPY_QUOTE_WRAP:${copyHintNonce}:`;
const COPY_QUOTE_CONTINUATION_REGEX = new RegExp(COPY_QUOTE_CONTINUATION_PREFIX + String.raw`([^\x1b]*)\x1b\\`, "gu");
const stripCopyQuoteContinuation = (text: string): string => text.replace(COPY_QUOTE_CONTINUATION_REGEX, "");
const stripCopyHints = (text: string): string =>
	text.includes("\x1b_AGJC_COPY_")
		? stripCopyTableWrap(
				stripCopyTableRanges(
					stripCopyCodeRow(stripCopyQuoteDepth(stripCopyQuoteContinuation(text))).replaceAll(COPY_ROW_START, ""),
				),
			)
		: text;
/**
 * Pair each rendered code token, at any nesting depth, with the original-spelling
 * text of the code token at the same tree position. A pair is kept only when the
 * texts agree once tabs are dropped: marked re-expands list-item tabs to its own
 * stops, so exact tab-replaced equality would refuse every list code block, and a
 * tab-induced structure change still cannot restore another block's text.
 */
const pairOriginalCode = (rendered: unknown, original: unknown, pairs: Map<Token, string>): void => {
	if (Array.isArray(rendered)) {
		if (!Array.isArray(original)) return;
		for (const [index, child] of rendered.entries()) pairOriginalCode(child, original[index], pairs);
		return;
	}
	if (typeof rendered !== "object" || rendered === null || typeof original !== "object" || original === null) return;
	const token = rendered as Token;
	const source = original as Token;
	if (token.type !== source.type) return;
	if (token.type === "code" && source.type === "code") {
		const bare = (text: string): string => text.replace(/[\t ]+/gu, " ");
		if (bare(source.text) === bare(token.text)) pairs.set(token, source.text);
		return;
	}
	if ("tokens" in token) pairOriginalCode(token.tokens, "tokens" in source ? source.tokens : undefined, pairs);
	if ("items" in token) pairOriginalCode(token.items, "items" in source ? source.items : undefined, pairs);
};
const copyQuoteGap = (text: string): string => {
	const match = COPY_QUOTE_CONTINUATION_REGEX.exec(text);
	COPY_QUOTE_CONTINUATION_REGEX.lastIndex = 0;
	if (!match) return "";
	try {
		return decodeURIComponent(match[1]!);
	} catch {
		return "";
	}
};

const STRICT_STRIKETHROUGH_REGEX = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;

// marked's setext-heading rule walks the whole paragraph, one lazily extended
// character at a time, before it can fail, and a streamed message is lexed
// again as it grows. For a long paragraph with no blank line (pasted logs,
// hard-wrapped output) that rule alone dominates the render. A setext heading
// needs an underline line of `=` or `-` inside the same paragraph, so one
// native scan looks for whichever comes first, that underline or the end of
// the paragraph, and the real rule runs only when it is the underline.
//
// Both alternatives follow marked 18's GFM `lheading` rule. The paragraph
// ends where that rule stops extending it: at a blank line, or at a line that
// starts with four spaces or a tab, `#`, `>`, a fence, a list marker, an HTML
// tag or a table delimiter row. Each stop is one the rule has, so the
// scan never ends a paragraph the rule would have continued, and all of the
// rule's stops are here so that paragraphs split by such lines are not
// scanned to the next blank line. The underline comes first in the
// alternation because a line such as `- ` is both an underline and a list
// marker, and the rule reads it as an underline. The capture group is set
// only when the paragraph end matched.
const SETEXT_FIRST_STOP_REGEX =
	/\n(?: {0,3}(?:=+|-+) *(?:\n|$)|(\s*?\n| {4}| {0,3}(?:\t|#|>|`{3,}|~{3,}|(?:[*+-]|\d{1,9}[.)]) |<[^\n>]+>\n|\|?(?:[:\- ]*\|)+[:\- ]*\n)))/;

class StrictStrikethroughTokenizer extends Tokenizer {
	override lheading(src: string): Tokens.Heading | undefined {
		const stop = SETEXT_FIRST_STOP_REGEX.exec(src);
		if (stop === null || stop[1] !== undefined) return undefined;
		return super.lheading(src);
	}

	override del(src: string): Tokens.Del | undefined {
		const match = STRICT_STRIKETHROUGH_REGEX.exec(src);
		if (!match) {
			return undefined;
		}

		const text = match[2];
		return {
			type: "del",
			raw: match[0],
			text,
			tokens: this.lexer.inlineTokens(text),
		};
	}
}

const markdownParser = new Marked();
markdownParser.setOptions({
	tokenizer: new StrictStrikethroughTokenizer(),
});

// ---------------------------------------------------------------------------
// Module-level LRU render cache
// ---------------------------------------------------------------------------
// Each session-tree navigation discards and recreates Markdown component
// instances, so the per-instance #cachedLines field is always cold on first
// render of a fresh component. This module-level cache survives across
// component lifetimes and eliminates redundant marked.lexer + highlightCode
// (Rust FFI) work for content/layout combinations already seen this session.

const RENDER_CACHE_MAX = 256; // sane cap: ~256 distinct message × width combos
const DOCUMENT_CACHE_SIZE = 8 * 1024 * 1024;
const DOCUMENT_ENTRY_SIZE = 1024 * 1024;
const CACHED_COPY_SOURCE_ID = "cached";

/** Account retained payload, not live heap. Stop once admission is impossible. */
export function getMarkdownCacheEntryAccountedSize(key: string, value: unknown, cap: number): number {
	let size = 64 + key.length * 2;
	const visited = new Set<object>();
	const pending: Iterator<unknown>[] = [[value][Symbol.iterator]()];
	function* objects(object: object, array: boolean): Generator<object> {
		for (const name in object) {
			if (!Object.hasOwn(object, name)) continue;
			// Array indices are canonical uint32 strings, excluding 2^32 - 1.
			const index = array ? Number(name) >>> 0 : 0;
			if (!array || index === 0xffffffff || String(index) !== name) {
				size += 16 + name.length * 2;
				if (size > cap) return;
			}
			const child = (object as Record<string, unknown>)[name];
			if (typeof child === "string") size += child.length * 2;
			else if (typeof child === "number") size += 8;
			else if (typeof child === "boolean") size += 4;
			else if (child !== null && typeof child === "object") yield child;
			if (size > cap) return;
		}
	}
	while (pending.length && size <= cap) {
		const next = pending[pending.length - 1].next();
		if (next.done) {
			pending.pop();
			continue;
		}
		const item = next.value;
		if (typeof item === "string") size += item.length * 2;
		else if (typeof item === "number") size += 8;
		else if (typeof item === "boolean") size += 4;
		else if (item !== null && typeof item === "object" && !visited.has(item)) {
			visited.add(item);
			const array = Array.isArray(item);
			size += array ? 24 + item.length * 8 : 32;
			if (size <= cap) pending.push(objects(item, array));
		}
	}
	return size > cap ? cap + 1 : size;
}

interface MarkdownRenderCacheEntry {
	source: string;
	lines: string[];
	anchorSpans?: Array<ViewportAnchorSpan | null>;
}

const RENDER_ENTRY_BASE_SIZE = 64 + 32 + 16 + "source".length * 2 + 16 + "lines".length * 2 + 24;
const ANCHOR_SPAN_SIZE =
	32 + 4 * 16 + 4 * 8 + 2 * ("graphemeStart".length + "graphemeEnd".length + "cellStart".length + "cellEnd".length);

function renderCacheEntrySize(entry: MarkdownRenderCacheEntry, key: string): number {
	// These arrays and distinct span records are constructed exclusively by #render,
	// with no custom properties, sharing or cycles. Account that owned schema without
	// allocating the generic token-graph traversal machinery.
	let size = RENDER_ENTRY_BASE_SIZE + key.length * 2 + entry.source.length * 2 + entry.lines.length * 8;
	if (size > DOCUMENT_ENTRY_SIZE) return DOCUMENT_ENTRY_SIZE + 1;
	for (const line of entry.lines) {
		size += line.length * 2;
		if (size > DOCUMENT_ENTRY_SIZE) return DOCUMENT_ENTRY_SIZE + 1;
	}
	if (entry.anchorSpans) {
		size += 16 + "anchorSpans".length * 2 + 24 + entry.anchorSpans.length * 8;
		if (size > DOCUMENT_ENTRY_SIZE) return DOCUMENT_ENTRY_SIZE + 1;
		for (const span of entry.anchorSpans) {
			if (span) size += ANCHOR_SPAN_SIZE;
			if (size > DOCUMENT_ENTRY_SIZE) return DOCUMENT_ENTRY_SIZE + 1;
		}
	}
	return size;
}

const renderCache = new LRUCache<string, MarkdownRenderCacheEntry>({
	max: RENDER_CACHE_MAX,
	maxSize: DOCUMENT_CACHE_SIZE,
	maxEntrySize: DOCUMENT_ENTRY_SIZE,
	sizeCalculation: renderCacheEntrySize,
});
const PARSE_CACHE_MAX = 128;
const parseCache = new LRUCache<string, { source: string; tokens: Token[] }>({
	max: PARSE_CACHE_MAX,
	maxSize: DOCUMENT_CACHE_SIZE,
	maxEntrySize: DOCUMENT_ENTRY_SIZE,
	sizeCalculation: (value, key) => getMarkdownCacheEntryAccountedSize(key, value, DOCUMENT_ENTRY_SIZE),
});
const MARKDOWN_STREAM_THROTTLE_MS = 64;
let markdownNow = (): number => performance.now();

// Viewport anchor offsets are numbered over each top-level token's width-invariant
// source-text span (scaled to leave room for content rows) instead of the
// width-dependent rendered glyph stream. HR fill length, per-row blockquote
// prefixes, and boxed/raw table topology all change the rendered glyph count with
// width; source-text spans do not, so anchors resolve to the same content after a
// topology-changing reflow (#2031). The scale guarantees each content row a
// positive, non-overlapping sub-span even when a token wraps into more rows than
// its source has characters.
const ANCHOR_SOURCE_SCALE = 1 << 16;

/** Test-only clock seam for streaming throttle tests. */
export function __setMarkdownNowForTest(now: (() => number) | undefined): void {
	markdownNow = now ?? (() => performance.now());
}

// Per-code-block highlight cache (F3): keyed by theme + lang + code so streaming
// appends only highlight new/changed blocks instead of re-highlighting the whole
// prefix on every chunk. Bounded LRU; cleared on theme change via clearRenderCache().
const HIGHLIGHT_CACHE_MAX = 512;
const HIGHLIGHT_ENTRY_SIZE = 512 * 1024;
interface MarkdownHighlightCacheEntry {
	lang: string;
	code: string;
	lines: string[];
}

const highlightCache = new LRUCache<string, MarkdownHighlightCacheEntry>({
	max: HIGHLIGHT_CACHE_MAX,
	maxSize: 4 * 1024 * 1024,
	maxEntrySize: HIGHLIGHT_ENTRY_SIZE,
	sizeCalculation: (value, key) => getMarkdownCacheEntryAccountedSize(key, value, HIGHLIGHT_ENTRY_SIZE),
});

export interface MarkdownCacheStats {
	count: number;
	accountedSize: number;
	max: number;
	maxSize: number;
	maxEntrySize: number;
}

/** Detached diagnostics; exposes neither entries nor mutable budgets. */
export function getMarkdownCacheStats(): Record<"render" | "parse" | "highlight", MarkdownCacheStats> {
	const snapshot = (cache: {
		size: number;
		calculatedSize: number;
		max: number;
		maxSize: number;
		maxEntrySize: number;
	}): MarkdownCacheStats => ({
		count: cache.size,
		accountedSize: cache.calculatedSize,
		max: cache.max,
		maxSize: cache.maxSize,
		maxEntrySize: cache.maxEntrySize,
	});
	return { render: snapshot(renderCache), parse: snapshot(parseCache), highlight: snapshot(highlightCache) };
}

// F18: cap synchronous (Rust FFI) syntax highlighting so a single huge fenced block
// cannot stall the UI thread; oversized blocks render plain with a sanitized marker.
const MAX_HIGHLIGHT_BYTES = 200_000;
const MAX_HIGHLIGHT_LINES = 2000;
let highlightCallCount = 0;
/** Test/diagnostic seam: number of synchronous highlight invocations since the last reset. */
export function getMarkdownHighlightCallCount(): number {
	return highlightCallCount;
}
export function resetMarkdownHighlightCallCount(): void {
	highlightCallCount = 0;
}

/** Test-only performance counters for advisory baseline tests. */
export const __markdownPerfCounters = {
	lexerInvocations: 0,
	lexedBytes: 0,
	svgFenceDetectionCalls: 0,
	highlightAdmissionScans: 0,
	reset(): void {
		this.lexerInvocations = 0;
		this.lexedBytes = 0;
		this.svgFenceDetectionCalls = 0;
		this.highlightAdmissionScans = 0;
	},
};

// Full-content 64-bit wyhash over every byte (no lossy sampling). Cache hits
// additionally verify entry.source against the normalized text, so even a
// hash collision can never return another message's render.
function markdownContentKey(text: string): string {
	return `${text.length}:${Bun.hash(text).toString(36)}`;
}

function wrapTextIfNeeded(line: string, width: number): string[] {
	return wrapTextWithAnsi(line, width);
}

/** Drop all L2 cache entries. Call on theme change to prevent stale styled output. */
export function clearRenderCache(): void {
	renderCache.clear();
	parseCache.clear();
	highlightCache.clear();
}

/**
 * Insertion-time UTF-16 accounting of global keys/tokens/lines/anchors, not heap or RSS.
 * Rendered arrays are borrowed cache payloads: callers must not mutate them.
 */
export function getRenderCacheRetainedBytes(): number {
	return renderCache.calculatedSize + parseCache.calculatedSize + highlightCache.calculatedSize;
}

// Stable numeric IDs for structural theme/style objects (no ID field on type).
// Symbol-keyed so the id travels with the object and is invisible to consumers.
const kObjectId = Symbol("markdown.objectId");
type WithObjectId = object & { [kObjectId]?: number };
let nextObjectId = 0;
function objectId(o: object): number {
	const tagged = o as WithObjectId;
	let id = tagged[kObjectId];
	if (id === undefined) {
		id = nextObjectId++;
		tagged[kObjectId] = id;
	}
	return id;
}

/**
 * Default text styling for markdown content.
 * Applied to all text unless overridden by markdown formatting.
 */
export interface DefaultTextStyle {
	/** Foreground color function */
	color?: (text: string) => string;
	/** Background color function */
	bgColor?: (text: string) => string;
	/** Bold text */
	bold?: boolean;
	/** Italic text */
	italic?: boolean;
	/** Strikethrough text */
	strikethrough?: boolean;
	/** Underline text */
	underline?: boolean;
}

/**
 * Theme functions for markdown elements.
 * Each function takes text and returns styled text with ANSI codes.
 */
export interface MarkdownTheme {
	heading: (text: string) => string;
	link: (text: string) => string;
	linkUrl: (text: string) => string;
	code: (text: string) => string;
	codeBlock: (text: string) => string;
	codeBlockBorder: (text: string) => string;
	quote: (text: string) => string;
	quoteBorder: (text: string) => string;
	hr: (text: string) => string;
	listBullet: (text: string) => string;
	bold: (text: string) => string;
	italic: (text: string) => string;
	strikethrough: (text: string) => string;
	underline: (text: string) => string;
	highlightCode?: (code: string, lang?: string) => string[];
	/**
	 * Resolve a mermaid ASCII rendering by fenced block source text.
	 * Return null to fall back to fenced code rendering.
	 */
	resolveMermaidAscii?: (source: string) => string | null;
	/**
	 * Resolve an SVG figure component by fenced block source text. Components
	 * are retained by fence order. Return null for a stable fenced-code fallback
	 * that disposes a previous component; return undefined for a fallback that
	 * preserves the previous component and should be retried on the next render.
	 */
	resolveSvgFigure?: (source: string, context: SvgFigureResolveContext) => Component | null | undefined;
	symbols: SymbolTheme;
}

export interface SvgFigureResolveContext {
	/** Whether the containing message is still streaming. */
	streaming: boolean;
	/** The individual code fence has received its closing marker. */
	closed: boolean;
	/** Request a repaint after the figure's asynchronous output changes. */
	onChange: () => void;
	/** Available render width in terminal cells. */
	width: number;
	/** The component previously resolved for this fence position, if any. */
	previous?: Component;
}

interface InlineStyleContext {
	applyText: (text: string) => string;
	stylePrefix: string;
}

type ListToken = Token & { items: Array<{ tokens?: Token[] }>; ordered: boolean; start?: number };
type TableCellToken = { tokens?: Token[] };
type TableToken = Token & { header: TableCellToken[]; rows: TableCellToken[][]; raw?: string };

/** Relative markdown links follow the active session's process cwd and home. */
function markdownLinkContextKey(): string {
	let cwd = "<unavailable>";
	let home = "<unavailable>";
	try {
		cwd = process.cwd();
	} catch {}
	try {
		home = os.homedir();
	} catch {}
	return `${cwd}\x00${home}`;
}

/** Decodes valid `%XX` runs; a `%` that does not start a valid UTF-8 escape stays a literal percent sign. */
function decodePercentEscapes(value: string): string {
	return value.replace(/(?:%[0-9a-f]{2})+/giu, escapes => {
		try {
			return decodeURIComponent(escapes);
		} catch {
			return escapes;
		}
	});
}

/**
 * Converts a local Markdown link destination to an absolute `file://` URI. The destination is a URI
 * reference: its path may be percent-encoded, and `?` or `#` starts the query or fragment, which stay
 * URI components instead of becoming part of the filename.
 */
function localFileUri(target: string): string {
	const suffixStart = target.search(/[?#]/u);
	const pathPart = suffixStart === -1 ? target : target.slice(0, suffixStart);
	const suffix = suffixStart === -1 ? "" : target.slice(suffixStart);
	const filePath = decodePercentEscapes(pathPart);
	let absolutePath: string;
	if (path.isAbsolute(filePath)) {
		absolutePath = filePath;
	} else if (filePath === "~") {
		absolutePath = os.homedir();
	} else if (filePath.startsWith("~/")) {
		absolutePath = path.resolve(os.homedir(), filePath.slice(2));
	} else {
		absolutePath = path.resolve(process.cwd(), filePath);
	}
	const fileUrl = url.pathToFileURL(absolutePath);
	return suffix ? new URL(suffix, fileUrl).href : fileUrl.href;
}

function formatHyperlink(text: string, target: string): string {
	if (!TERMINAL.hyperlinks || !target) {
		return text;
	}

	if (/[\u0000-\u001f\u007f-\u009f]/u.test(target)) {
		return text;
	}

	// `#fragment` and `//authority/path` (network-path reference) are URI references, not local paths.
	let destination = target;
	if (
		!target.startsWith("#") &&
		!target.startsWith("//") &&
		(path.isAbsolute(target) || !/^[a-z][a-z\d+.-]*:/iu.test(target))
	) {
		try {
			destination = localFileUri(target);
		} catch {
			return text;
		}
	}

	return `\x1b]8;;${destination}\x07${text}\x1b]8;;\x07`;
}

function stripHtmlComments(raw: string): string {
	let result = "";
	let index = 0;

	while (index < raw.length) {
		const start = raw.indexOf("<!--", index);
		if (start < 0) {
			result += raw.slice(index);
			break;
		}

		result += raw.slice(index, start);
		const end = raw.indexOf("-->", start + 4);
		if (end < 0) {
			result += raw.slice(start);
			break;
		}
		index = end + 3;
	}

	return result;
}

// Untrusted source is sanitized before marked parses it. Theme SGR, OSC 8, and
// copy APCs are added later and must stay. sanitizeText drops CR, which is a
// line break today, so normalize CR/CRLF to LF first.
function sanitizeMarkdownSource(text: string | null | undefined): string {
	// Guard against undefined/null during streaming — partial JSON can leave fields unpopulated.
	if (typeof text !== "string") return "";
	return sanitizeText(text.replace(/\r\n/g, "\n").replace(/\r/g, "\n"));
}

interface StreamingPrefixCache {
	source: string;
	fullSource: string;
	tokens: Token[];
	srcOffset: number;
	envKey: string;
	contentLines: string[];
	wrappedSpans?: Array<ViewportAnchorSpan | null>;
}

function hasLinkDefinitions(tokens: Token[]): boolean {
	const links = (tokens as { links?: Record<string, unknown> }).links;
	if (links && Object.keys(links).length > 0) return true;
	for (let i = 0; i < tokens.length; i += 1) {
		if (tokens[i]?.type === "def") return true;
	}
	return false;
}

function hasSvgCodeToken(tokens: Token[]): boolean {
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token?.type !== "code") continue;
		if (token.lang?.trim().split(/[ \t]/, 1)[0]?.toLowerCase() === "svg") return true;
	}
	return false;
}

/**
 * Inline lexer state left after `token`, or `undefined` when the token holds no inline HTML.
 * Marked keeps `inLink` and `inRawBlock` across blocks, and each inline `html` token records
 * the state after itself, so the last one in document order is the state the lexer carries on.
 */
function inlineHtmlStateAfter(token: Token): { inLink: boolean; inRawBlock: boolean } | undefined {
	let state: { inLink: boolean; inRawBlock: boolean } | undefined;
	const visit = (current: Token): void => {
		const node = current as {
			type: string;
			block?: boolean;
			inLink?: boolean;
			inRawBlock?: boolean;
			tokens?: Token[];
			items?: Token[];
			header?: Array<{ tokens?: Token[] }>;
			rows?: Array<Array<{ tokens?: Token[] }>>;
		};
		if (node.type === "html" && node.block === false) {
			state = { inLink: node.inLink === true, inRawBlock: node.inRawBlock === true };
		}
		for (const child of node.tokens ?? []) visit(child);
		for (const item of node.items ?? []) visit(item);
		for (const cell of node.header ?? []) for (const child of cell.tokens ?? []) visit(child);
		for (const row of node.rows ?? []) for (const cell of row) for (const child of cell.tokens ?? []) visit(child);
	};
	visit(token);
	return state;
}

/**
 * Find the latest top-level block boundary in `tokens` whose prefix is safe to
 * freeze across append-only streaming updates.
 *
 * Freezing stops immediately after a blank-line `space` token that is followed
 * by a non-space block whose first line is already terminated (or followed by a
 * later token). Because `case "space"` renders independently of `nextTokenType`
 * and a terminated first line cannot retroactively change into a list item or
 * indented continuation of an earlier block, appending at EOF cannot alter any
 * frozen token or its rendered lines unless a later tail introduces a reference
 * link definition (checked via `hasLinkDefinitions` on the tail).
 *
 * The tail is lexed with fresh inline state, so a boundary is only eligible
 * while no inline `<a>` or raw `<pre>`/`<script>` element is open across it;
 * `tokens` must itself start from the default inline state.
 */
function findStableStreamingPrefixSplit(
	tokens: Token[],
	expectedTextLength: number,
): { split: number; rawLength: number } | undefined {
	if (tokens.length < 2 || hasLinkDefinitions(tokens)) return undefined;
	let totalRaw = 0;
	const prefixRawLengths: number[] = new Array(tokens.length);
	const defaultInlineStateAfter: boolean[] = new Array(tokens.length);
	let inlineStateIsDefault = true;
	for (let i = 0; i < tokens.length; i += 1) {
		const raw = (tokens[i] as { raw?: unknown }).raw;
		if (typeof raw !== "string") return undefined;
		totalRaw += raw.length;
		prefixRawLengths[i] = totalRaw;
		const htmlState = inlineHtmlStateAfter(tokens[i]!);
		if (htmlState) inlineStateIsDefault = !htmlState.inLink && !htmlState.inRawBlock;
		defaultInlineStateAfter[i] = inlineStateIsDefault;
	}
	if (totalRaw !== expectedTextLength) return undefined;

	for (let split = tokens.length - 1; split >= 1; split -= 1) {
		const sep = tokens[split - 1]!;
		const next = tokens[split]!;
		if (sep.type !== "space" || next.type === "space") continue;
		if (!defaultInlineStateAfter[split - 1]) continue;
		const sepRaw = (sep as { raw: string }).raw;
		const nextRaw = (next as { raw: string }).raw;
		if (!sepRaw.endsWith("\n")) continue;
		if (split === tokens.length - 1 && !nextRaw.includes("\n")) continue;
		return { split, rawLength: prefixRawLengths[split - 1]! };
	}
	return undefined;
}

export class Markdown implements Component {
	#text: string;
	#paddingX: number; // Left/right padding
	#paddingY: number; // Top/bottom padding
	#defaultTextStyle?: DefaultTextStyle;
	#theme: MarkdownTheme;
	#defaultStylePrefix?: string;
	/** Number of spaces used to indent code block content. */
	#codeBlockIndent: number;
	#copySourceId = crypto.randomUUID();
	#cachedCopyEnabled = false;
	/** Original-spelling lex, reused while the text is unchanged (streaming re-renders). */
	#originalParse?: { source: string; tokens: Token[] };
	/** Code tokens emitted as code rows while rendering one top-level token, in row order. */
	#emittedCode: Token[] = [];

	// Cache for rendered output
	#cachedText?: string;
	#cachedWidth?: number;
	#cachedLines?: string[];
	#cachedAnchorSpans?: Array<ViewportAnchorSpan | null>;
	#currentParse?: { source: string; tokens: Token[] };
	#streamPrefix?: StreamingPrefixCache;
	#rejectedParseKey?: string;

	#streaming = false;
	#lastFullParseAt = 0;
	#onStaleThrottle?: () => void;
	#staleThrottleTimer?: ReturnType<typeof setTimeout>;
	#mayHaveDynamicSvgFigures: boolean;
	#svgFenceDetectionPending = false;
	#svgResolverAvailable: boolean;
	#hasActiveDynamicSvgFigures = false;
	#hasRetryableSvgFigureFallback = false;
	#cachedImageProtocol: typeof TERMINAL.imageProtocol | undefined;
	#cachedLinkContextKey?: string;
	#dynamicFigures = new Map<number, Component>();
	#nextDynamicFigureIndex = 0;
	#disposed = false;

	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		codeBlockIndent: number = 2,
	) {
		const source = sanitizeMarkdownSource(text);
		this.#text = source;
		this.#svgResolverAvailable = theme.resolveSvgFigure !== undefined;
		if (this.#svgResolverAvailable) __markdownPerfCounters.svgFenceDetectionCalls++;
		this.#mayHaveDynamicSvgFigures = this.#svgResolverAvailable && hasSvgFence(source);
		this.#paddingX = paddingX;
		this.#paddingY = paddingY;
		this.#theme = theme;
		this.#defaultTextStyle = defaultTextStyle;
		this.#codeBlockIndent = Math.max(0, Math.floor(codeBlockIndent));
	}

	setOnStaleThrottle(callback: (() => void) | undefined): void {
		this.#onStaleThrottle = callback;
	}

	setText(text: string, options?: { streaming?: boolean }): void {
		const source = sanitizeMarkdownSource(text);
		if (options?.streaming !== undefined) {
			this.setStreaming(options.streaming);
		}
		if (this.#text !== source) this.#rejectedParseKey = undefined;
		const textChanged = this.#text !== source;
		this.#text = source;
		const svgResolverAvailable = this.#theme.resolveSvgFigure !== undefined;
		const svgResolverChanged = svgResolverAvailable !== this.#svgResolverAvailable;
		this.#svgResolverAvailable = svgResolverAvailable;
		if (svgResolverChanged) {
			this.#streamPrefix = undefined;
		}
		if (!svgResolverAvailable) {
			this.#mayHaveDynamicSvgFigures = false;
			this.#svgFenceDetectionPending = false;
		} else if (this.#streaming) {
			// Streaming writes already feed the throttled lexer; don't rescan the growing
			// document here before that parse budget gets a chance to run.
			if (textChanged || svgResolverChanged) this.#svgFenceDetectionPending = true;
		} else {
			__markdownPerfCounters.svgFenceDetectionCalls++;
			this.#mayHaveDynamicSvgFigures = hasSvgFence(source);
			this.#svgFenceDetectionPending = false;
		}
		if (this.#streaming) {
			return;
		}
		this.invalidate();
	}

	setStreaming(streaming: boolean): void {
		if (this.#streaming === streaming) return;
		this.#streaming = streaming;
		if (!streaming) {
			this.#clearStaleThrottleTimer();
			this.#streamPrefix = undefined;
			this.#lastFullParseAt = 0;
			this.invalidate();
		}
	}

	#clearStaleThrottleTimer(): void {
		if (!this.#staleThrottleTimer) return;
		clearTimeout(this.#staleThrottleTimer);
		this.#staleThrottleTimer = undefined;
	}

	#armStaleThrottleTimer(remainingMs: number): void {
		if (!this.#onStaleThrottle || this.#staleThrottleTimer || this.#cachedText === this.#text) return;
		this.#staleThrottleTimer = setTimeout(
			() => {
				this.#staleThrottleTimer = undefined;
				if (this.#streaming && this.#cachedText !== this.#text) {
					this.#onStaleThrottle?.();
				}
			},
			Math.max(0, remainingMs),
		);
		this.#staleThrottleTimer.unref?.();
	}

	dispose(): void {
		this.#disposed = true;
		this.#clearStaleThrottleTimer();
		this.#currentParse = undefined;
		this.#originalParse = undefined;
		this.#streamPrefix = undefined;
		this.#rejectedParseKey = undefined;
		this.#disposeDynamicFiguresFrom(0);
	}

	invalidate(): void {
		this.#cachedText = undefined;
		this.#cachedWidth = undefined;
		this.#cachedLines = undefined;
		this.#cachedAnchorSpans = undefined;
		this.#streamPrefix = undefined;
		this.#lastFullParseAt = 0;
		this.#clearStaleThrottleTimer();
	}

	#disposeDynamicFiguresFrom(startIndex: number): void {
		for (const [index, component] of this.#dynamicFigures) {
			if (index < startIndex) continue;
			this.#dynamicFigures.delete(index);
			component.dispose?.();
		}
	}

	#resolveDynamicFigure(source: string, closed: boolean, width: number): Component | undefined {
		const index = this.#nextDynamicFigureIndex++;
		const previous = this.#dynamicFigures.get(index);
		const component = this.#theme.resolveSvgFigure?.(source, {
			streaming: this.#streaming,
			closed,
			width,
			onChange: () => {
				if (this.#disposed) return;
				this.invalidate();
				this.#onStaleThrottle?.();
			},
			previous,
		});
		if (component) {
			if (previous && previous !== component) previous.dispose?.();
			this.#dynamicFigures.set(index, component);
			this.#hasActiveDynamicSvgFigures = true;
			return component;
		}
		if (component === undefined) {
			this.#hasRetryableSvgFigureFallback = true;
			if (previous) this.#dynamicFigures.set(index, previous);
		} else if (previous) {
			// A stable fallback no longer needs the component or any raster data it
			// retains. A future source change can create a fresh component.
			this.#dynamicFigures.delete(index);
			previous.dispose?.();
		}
		return undefined;
	}

	#exceedsHighlightCap(code: string): boolean {
		__markdownPerfCounters.highlightAdmissionScans += 1;
		// UTF-8 requires at least one byte per UTF-16 code unit, including lone
		// surrogates. Reject obviously oversized input without scanning or hashing it.
		if (code.length > MAX_HIGHLIGHT_BYTES) return true;
		// Check UTF-8 bytes before the JavaScript line scan so oversized Unicode
		// blocks do not pay for a scan whose result cannot change rejection.
		if (Buffer.byteLength(code, "utf8") > MAX_HIGHLIGHT_BYTES) return true;
		let newlines = 0;
		for (let i = 0; i < code.length; i++) {
			if (code.charCodeAt(i) === 10 && ++newlines >= MAX_HIGHLIGHT_LINES) return true;
		}
		return false;
	}

	#highlightCodeBlock(code: string, lang: string): string[] | null {
		if (!this.#theme.highlightCode) return null;
		// Avoid building/hashing keys for obviously oversized input. A cache hit
		// already passed the immutable byte/line caps; only misses need a scan.
		if (code.length > MAX_HIGHLIGHT_BYTES) return null;
		const key = `${objectId(this.#theme)}\x00${lang}\x00${code}`;
		const cached = highlightCache.get(key);
		if (cached?.lang === lang && cached.code === code) return cached.lines;
		if (this.#exceedsHighlightCap(code)) return null;
		highlightCallCount += 1;
		const result = this.#theme.highlightCode(code, lang || undefined);
		highlightCache.set(key, { lang, code, lines: result });
		return result;
	}

	/** `token` is the rendered code token; copy rows map it back to its original text. */
	#emitCodeBlock(lines: string[], token: Token, code: string, lang: string, codeIndent: string): void {
		this.#emittedCode.push(token);
		lines.push(`${this.#theme.codeBlockBorder(`\`\`\`${lang}`)}${COPY_CODE_ROW_PREFIX}open\x1b\\`);
		const highlighted = this.#highlightCodeBlock(code, lang);
		if (highlighted) {
			for (const hlLine of highlighted) {
				lines.push(`${COPY_ROW_START}${codeIndent}${hlLine}${COPY_CODE_ROW_PREFIX}content\x1b\\`);
			}
		} else {
			if (this.#theme.highlightCode && this.#exceedsHighlightCap(code)) {
				lines.push(`${codeIndent}${this.#theme.codeBlock("[syntax highlighting skipped: code block too large]")}`);
			}
			for (const codeLine of code.split("\n")) {
				lines.push(
					`${COPY_ROW_START}${codeIndent}${this.#theme.codeBlock(codeLine)}${COPY_CODE_ROW_PREFIX}content\x1b\\`,
				);
			}
		}
		lines.push(`${this.#theme.codeBlockBorder("```")}${COPY_CODE_ROW_PREFIX}close\x1b\\`);
	}

	render(width: number): string[] {
		return this.#render(width, false).lines;
	}

	/** Bind cached rows to this instance, or drop copy data when no copying TUI runs. */
	#bindCopySource(lines: string[], copyEnabled: boolean): string[] {
		this.#cachedCopyEnabled = copyEnabled;
		return copyEnabled ? lines.map(line => replaceCopyAnnotationSourceId(line, this.#copySourceId)) : lines;
	}

	#render(width: number, includeAnchors: boolean): { lines: string[]; spans?: Array<ViewportAnchorSpan | null> } {
		if (!this.#mayHaveDynamicSvgFigures) this.#disposeDynamicFiguresFrom(0);

		// L1: per-instance cache — fastest path for repeated renders of the same
		// instance at the same width (e.g. resize debounce, repeated redraws).
		const copyEnabled = copyAnnotationsEnabled();
		// Only bracketed Markdown can contain a link target; plain text stays shared.
		const linkContextKey = this.#text.includes("]") ? markdownLinkContextKey() : "";
		if (
			!this.#hasActiveDynamicSvgFigures &&
			!this.#hasRetryableSvgFigureFallback &&
			!this.#svgFenceDetectionPending &&
			this.#cachedLines &&
			this.#cachedText === this.#text &&
			this.#cachedWidth === width &&
			this.#cachedImageProtocol === TERMINAL.imageProtocol &&
			this.#cachedLinkContextKey === linkContextKey &&
			this.#cachedCopyEnabled === copyEnabled &&
			(!includeAnchors || this.#cachedAnchorSpans !== undefined)
		) {
			return { lines: this.#cachedLines, spans: this.#cachedAnchorSpans };
		}

		// Calculate available width for content (subtract horizontal padding)
		const contentWidth = Math.max(1, width - this.#paddingX * 2);

		if (
			!this.#hasActiveDynamicSvgFigures &&
			!this.#hasRetryableSvgFigureFallback &&
			this.#streaming &&
			this.#cachedLines &&
			this.#cachedWidth === width &&
			this.#cachedImageProtocol === TERMINAL.imageProtocol &&
			this.#cachedLinkContextKey === linkContextKey &&
			this.#cachedCopyEnabled === copyEnabled &&
			this.#lastFullParseAt > 0 &&
			(!includeAnchors || this.#cachedAnchorSpans !== undefined)
		) {
			const elapsedMs = markdownNow() - this.#lastFullParseAt;
			if (elapsedMs < MARKDOWN_STREAM_THROTTLE_MS) {
				this.#armStaleThrottleTimer(MARKDOWN_STREAM_THROTTLE_MS - elapsedMs);
				return { lines: this.#cachedLines, spans: this.#cachedAnchorSpans };
			}
		}

		this.#hasActiveDynamicSvgFigures = false;
		this.#hasRetryableSvgFigureFallback = false;

		// Don't render anything if there's no actual text
		if (!this.#text || this.#text.trim() === "") {
			this.#currentParse = undefined;
			this.#originalParse = undefined;
			this.#streamPrefix = undefined;
			this.#mayHaveDynamicSvgFigures = false;
			this.#svgFenceDetectionPending = false;
			this.#disposeDynamicFiguresFrom(0);
			const result: string[] = [];
			// Update per-instance cache
			this.#cachedText = this.#text;
			this.#cachedWidth = width;
			this.#cachedLines = result;
			this.#cachedCopyEnabled = copyEnabled;
			this.#cachedAnchorSpans = includeAnchors ? [] : undefined;
			this.#cachedImageProtocol = TERMINAL.imageProtocol;
			this.#cachedLinkContextKey = linkContextKey;
			return { lines: result, spans: this.#cachedAnchorSpans };
		}

		// Normalize tabs using the current configured indentation width.
		const renderedText = this.#text;
		const normalizedText = replaceTabs(renderedText);
		this.#clearStaleThrottleTimer();
		const contentKey = markdownContentKey(normalizedText);
		// Annotated rows carry original (tab-preserving) spelling, so they are keyed
		// and verified by the original text and never shared with stock entries. The
		// tab-expanded key stays in the copy key so a tab-width change misses.
		const renderCacheSource = copyEnabled ? renderedText : normalizedText;
		const renderContentKey = copyEnabled
			? renderedText === normalizedText
				? `copy:${contentKey}`
				: `copy:${contentKey}:${markdownContentKey(renderedText)}`
			: contentKey;

		// L2: module-level LRU — survives component disposal/recreation across
		// session-tree navigations. Key encodes every dimension that affects the
		// render output so different configurations never collide. The markdown
		// content dimension is a full-content hash; entries store the source text
		// and verify it on hit so hash collisions can never serve wrong output.
		const bgColorProbe = this.#defaultTextStyle?.bgColor ? this.#defaultTextStyle.bgColor("\x01") : "";
		const headingProbe = this.#theme.heading("");
		const linkContextSuffix = linkContextKey ? `\x00${linkContextKey}` : "";
		const envKey = `${width}\x00${this.#paddingX}\x00${this.#paddingY}\x00${this.#codeBlockIndent}\x00${objectId(this.#theme)}\x00${this.#defaultTextStyle ? objectId(this.#defaultTextStyle) : -1}\x00${TERMINAL.imageProtocol ?? ""}\x00${TERMINAL.hyperlinks ? 1 : 0}${linkContextSuffix}\x00${bgColorProbe}\x00${headingProbe}`;
		const cacheKey = `${renderContentKey}\x00${envKey}`;
		const hasSvgResolver = this.#theme.resolveSvgFigure !== undefined;
		const streamEnvKey = `${envKey}\x00${copyEnabled ? 1 : 0}\x00${includeAnchors ? 1 : 0}\x00${hasSvgResolver ? 1 : 0}`;
		const cached = renderCache.get(cacheKey);
		if (
			!this.#mayHaveDynamicSvgFigures &&
			!this.#svgFenceDetectionPending &&
			cached !== undefined &&
			cached.source === renderCacheSource &&
			(!includeAnchors || cached.anchorSpans !== undefined)
		) {
			// Populate L1 so subsequent calls from this instance are O(1) map lookup.
			this.#cachedText = renderedText;
			this.#cachedWidth = width;
			const lines = this.#bindCopySource(cached.lines, copyEnabled);
			this.#cachedLines = lines;
			this.#cachedAnchorSpans = cached.anchorSpans;
			this.#cachedImageProtocol = TERMINAL.imageProtocol;
			this.#cachedLinkContextKey = linkContextKey;
			if (!this.#streaming || this.#currentParse?.source !== normalizedText) this.#currentParse = undefined;
			if (!this.#streaming || this.#originalParse?.source !== renderedText) this.#originalParse = undefined;
			this.#streamPrefix = undefined;
			return { lines, spans: cached.anchorSpans };
		}

		// Incremental streaming path: when appending to a previously rendered
		// streaming prefix in the same render environment, lex and render only the
		// mutable tail after the last guaranteed-closed block boundary.
		const canUseStreamPrefix =
			this.#streaming &&
			!(copyEnabled && renderedText !== normalizedText) &&
			!this.#mayHaveDynamicSvgFigures &&
			this.#currentParse?.source !== normalizedText;
		const existingPrefix =
			canUseStreamPrefix &&
			this.#streamPrefix !== undefined &&
			this.#streamPrefix.envKey === streamEnvKey &&
			normalizedText.length > this.#streamPrefix.fullSource.length &&
			normalizedText.startsWith(this.#streamPrefix.fullSource) &&
			normalizedText.length > this.#streamPrefix.source.length &&
			normalizedText.startsWith(this.#streamPrefix.source)
				? this.#streamPrefix
				: undefined;

		let tokens: Token[] | undefined;
		let contentLines: string[];
		let wrappedSpans: Array<ViewportAnchorSpan | null> | undefined;
		let incrementalSlice:
			| {
					prefix: StreamingPrefixCache;
					tailText: string;
					tailTokens: Token[];
					tailContentLines: string[];
					tailWrappedSpans?: Array<ViewportAnchorSpan | null>;
					tokenEndLine: number[];
					tokenEndSrcOffset: number[];
			  }
			| undefined;

		if (existingPrefix) {
			const tailText = normalizedText.slice(existingPrefix.source.length);
			__markdownPerfCounters.lexerInvocations += 1;
			__markdownPerfCounters.lexedBytes += tailText.length;
			const tailTokens = markdownParser.lexer(tailText);
			const tailHasSvg = hasSvgResolver && hasSvgCodeToken(tailTokens);
			if (
				tailTokens.length > 0 &&
				tailTokens[0]!.type !== "space" &&
				!hasLinkDefinitions(tailTokens) &&
				!tailHasSvg
			) {
				this.#mayHaveDynamicSvgFigures = false;
				this.#svgFenceDetectionPending = false;
				tokens = existingPrefix.tokens.concat(tailTokens);
				if (this.#streaming && this.#text === renderedText) {
					this.#currentParse = { source: normalizedText, tokens };
				}
				this.#originalParse = undefined;
				const originalCode = new Map<Token, string>();
				if (copyEnabled) pairOriginalCode(tailTokens, tailTokens, originalCode);
				this.#nextDynamicFigureIndex = 0;
				const renderedTail = this.#renderTokensToContentLines({
					tokens: tailTokens,
					originalTokens: tailTokens,
					originalCode,
					tokenIndexOffset: existingPrefix.tokens.length,
					initialSrcOffset: existingPrefix.srcOffset,
					width,
					contentWidth,
					includeAnchors,
					copyEnabled,
				});
				this.#disposeDynamicFiguresFrom(this.#nextDynamicFigureIndex);
				contentLines = existingPrefix.contentLines.concat(renderedTail.contentLines);
				wrappedSpans = includeAnchors
					? (existingPrefix.wrappedSpans ?? []).concat(renderedTail.wrappedSpans ?? [])
					: undefined;
				incrementalSlice = {
					prefix: existingPrefix,
					tailText,
					tailTokens,
					tailContentLines: renderedTail.contentLines,
					tailWrappedSpans: renderedTail.wrappedSpans,
					tokenEndLine: renderedTail.tokenEndLine,
					tokenEndSrcOffset: renderedTail.tokenEndSrcOffset,
				};
			} else {
				this.#streamPrefix = undefined;
			}
		}

		let fullRendered:
			| {
					contentLines: string[];
					wrappedSpans?: Array<ViewportAnchorSpan | null>;
					tokenEndLine: number[];
					tokenEndSrcOffset: number[];
			  }
			| undefined;

		if (!tokens) {
			// Parse markdown to marked tokens. Parse cache is width/theme independent,
			// so the same content can be reused across resize/layout renders even when
			// final wrapped output must differ by width.
			const cachedParse = parseCache.get(contentKey);
			if (this.#currentParse?.source === normalizedText) {
				tokens = this.#currentParse.tokens;
			} else if (cachedParse !== undefined && cachedParse.source === normalizedText) {
				tokens = cachedParse.tokens;
			} else {
				__markdownPerfCounters.lexerInvocations += 1;
				__markdownPerfCounters.lexedBytes += normalizedText.length;
				tokens = markdownParser.lexer(normalizedText);
			}
			this.#mayHaveDynamicSvgFigures = this.#theme.resolveSvgFigure !== undefined && hasSvgCodeToken(tokens);
			this.#svgFenceDetectionPending = false;
			if (this.#streaming && this.#text === renderedText) {
				this.#currentParse = { source: normalizedText, tokens };
			}
			// Keep original token spelling (notably code tabs) separate from normalized
			// render tokens. It is used only as local row source or a one-row token copy.
			let originalTokens = tokens;
			if (copyEnabled && renderedText !== normalizedText) {
				if (this.#originalParse?.source === renderedText) {
					originalTokens = this.#originalParse.tokens;
					if (!this.#streaming) this.#originalParse = undefined;
				} else {
					__markdownPerfCounters.lexerInvocations += 1;
					__markdownPerfCounters.lexedBytes += renderedText.length;
					originalTokens = markdownParser.lexer(renderedText);
					this.#originalParse =
						this.#streaming && this.#text === renderedText
							? { source: renderedText, tokens: originalTokens }
							: undefined;
				}
			} else {
				this.#originalParse = undefined;
			}
			// Original code text for code blocks at any depth (inside quotes and lists too).
			const originalCode = new Map<Token, string>();
			if (copyEnabled) pairOriginalCode(tokens, originalTokens, originalCode);

			this.#nextDynamicFigureIndex = 0;
			fullRendered = this.#renderTokensToContentLines({
				tokens,
				originalTokens,
				originalCode,
				tokenIndexOffset: 0,
				initialSrcOffset: 0,
				width,
				contentWidth,
				includeAnchors,
				copyEnabled,
			});
			this.#disposeDynamicFiguresFrom(this.#nextDynamicFigureIndex);
			contentLines = fullRendered.contentLines;
			wrappedSpans = fullRendered.wrappedSpans;
		}

		// Add top/bottom padding (empty lines)
		const bgFn = this.#defaultTextStyle?.bgColor;
		const emptyLine = padding(width);
		const emptyLines: string[] = [];
		for (let i = 0; i < this.#paddingY; i++) {
			const line = bgFn ? applyBackgroundToLine(emptyLine, width, bgFn) : emptyLine;
			emptyLines.push(line);
		}

		const rawResult = [...emptyLines, ...contentLines!, ...emptyLines];
		const rawAnchorSpans = wrappedSpans && [
			...emptyLines.map(() => null),
			...wrappedSpans,
			...emptyLines.map(() => null),
		];
		const result = rawResult.length > 0 ? rawResult : [""];
		const anchorSpans = rawResult.length > 0 ? rawAnchorSpans : wrappedSpans ? [null] : undefined;

		// Styling callbacks may replace text or end streaming. Publish ownership
		// only after they finish, and never attach an old rejection to new text.
		if (!this.#streaming && this.#text === renderedText) {
			const completedParse = parseCache.get(contentKey);
			// Reparse rejected documents on reflow without retaining their tokens.
			// Occupied collisions still retry admission to preserve replacement rules.
			if (
				completedParse?.source !== normalizedText &&
				(this.#rejectedParseKey !== contentKey || completedParse !== undefined)
			) {
				parseCache.set(contentKey, { source: normalizedText, tokens });
				this.#rejectedParseKey = parseCache.has(contentKey) ? undefined : contentKey;
			}
		}
		if (!this.#streaming || this.#text !== renderedText) {
			this.#currentParse = undefined;
			this.#originalParse = undefined;
			this.#streamPrefix = undefined;
		} else if (
			this.#mayHaveDynamicSvgFigures ||
			this.#hasActiveDynamicSvgFigures ||
			this.#hasRetryableSvgFigureFallback ||
			(copyEnabled && renderedText !== normalizedText)
		) {
			this.#streamPrefix = undefined;
		} else if (incrementalSlice) {
			incrementalSlice.prefix.fullSource = normalizedText;
			const nextSplit = findStableStreamingPrefixSplit(
				incrementalSlice.tailTokens,
				incrementalSlice.tailText.length,
			);
			if (nextSplit) {
				const frozenEndLine = incrementalSlice.tokenEndLine[nextSplit.split - 1] ?? 0;
				const frozenSrcOffset =
					incrementalSlice.tokenEndSrcOffset[nextSplit.split - 1] ?? incrementalSlice.prefix.srcOffset;
				incrementalSlice.prefix.source += incrementalSlice.tailText.slice(0, nextSplit.rawLength);
				for (let i = 0; i < nextSplit.split; i += 1) {
					incrementalSlice.prefix.tokens.push(incrementalSlice.tailTokens[i]!);
				}
				for (let i = 0; i < frozenEndLine; i += 1) {
					incrementalSlice.prefix.contentLines.push(incrementalSlice.tailContentLines[i]!);
				}
				if (includeAnchors && incrementalSlice.prefix.wrappedSpans && incrementalSlice.tailWrappedSpans) {
					for (let i = 0; i < frozenEndLine; i += 1) {
						incrementalSlice.prefix.wrappedSpans.push(incrementalSlice.tailWrappedSpans[i] ?? null);
					}
				}
				incrementalSlice.prefix.srcOffset = frozenSrcOffset;
			}
		} else if (fullRendered) {
			const initialSplit = findStableStreamingPrefixSplit(tokens, normalizedText.length);
			if (initialSplit) {
				const frozenEndLine = fullRendered.tokenEndLine[initialSplit.split - 1] ?? 0;
				const frozenSrcOffset = fullRendered.tokenEndSrcOffset[initialSplit.split - 1] ?? 0;
				this.#streamPrefix = {
					source: normalizedText.slice(0, initialSplit.rawLength),
					fullSource: normalizedText,
					tokens: tokens.slice(0, initialSplit.split),
					srcOffset: frozenSrcOffset,
					envKey: streamEnvKey,
					contentLines: fullRendered.contentLines.slice(0, frozenEndLine),
					...(includeAnchors ? { wrappedSpans: (fullRendered.wrappedSpans ?? []).slice(0, frozenEndLine) } : {}),
				};
			} else {
				this.#streamPrefix = undefined;
			}
		}

		// Active figures and retryable fallbacks must render again. A stable
		// fenced-code fallback is safe in this instance's L1 cache, but possible
		// SVG fences stay out of shared L2 because resolver state can vary by instance.
		const copyBoundResult = this.#bindCopySource(result, copyEnabled);
		if (this.#hasActiveDynamicSvgFigures || this.#hasRetryableSvgFigureFallback) {
			this.#cachedText = undefined;
			this.#cachedWidth = undefined;
			this.#cachedLines = undefined;
			this.#cachedAnchorSpans = undefined;
			this.#cachedImageProtocol = undefined;
			this.#cachedLinkContextKey = undefined;
		} else {
			this.#cachedText = renderedText;
			this.#cachedWidth = width;
			this.#cachedLines = copyBoundResult;
			this.#cachedAnchorSpans = anchorSpans;
			this.#cachedImageProtocol = TERMINAL.imageProtocol;
			this.#cachedLinkContextKey = linkContextKey;
			this.#lastFullParseAt = markdownNow();
		}

		// Update L2 module-level LRU so future instances with the same key skip
		// the marked.lexer + highlightCode (Rust FFI) work entirely.
		if (!this.#streaming && !this.#mayHaveDynamicSvgFigures) {
			renderCache.set(cacheKey, {
				source: renderCacheSource,
				lines: result,
				...(anchorSpans ? { anchorSpans } : {}),
			});
		}

		return { lines: copyBoundResult, spans: anchorSpans };
	}

	#renderTokensToContentLines(params: {
		tokens: Token[];
		originalTokens: Token[];
		originalCode: Map<Token, string>;
		tokenIndexOffset: number;
		initialSrcOffset: number;
		width: number;
		contentWidth: number;
		includeAnchors: boolean;
		copyEnabled: boolean;
	}): {
		contentLines: string[];
		wrappedSpans?: Array<ViewportAnchorSpan | null>;
		tokenEndLine: number[];
		tokenEndSrcOffset: number[];
	} {
		const {
			tokens,
			originalTokens,
			originalCode,
			tokenIndexOffset,
			initialSrcOffset,
			width,
			contentWidth,
			includeAnchors,
			copyEnabled,
		} = params;

		// Tab expansion can change block structure (an indented-code tab becomes a
		// paragraph), shifting token indexes. An original token is trusted only when
		// it spells exactly the rendered token.
		const originalAt = (i: number): Token | undefined => {
			const original = originalTokens[i];
			const raw = (tokens[i] as { raw?: unknown } | undefined)?.raw;
			return original && typeof original.raw === "string" && replaceTabs(original.raw) === raw
				? original
				: undefined;
		};

		// Convert tokens to styled terminal output. When anchoring, record each
		// top-level token's rendered-line range plus a width-invariant source-text
		// span (cumulative marked-token `raw` lengths) so viewport anchors are
		// numbered over stable source identities instead of the rendered glyph
		// stream (#2031).
		const renderedLines: string[] = [];
		const tokenBoundaries: Array<{
			start: number;
			end: number;
			srcLo: number;
			srcHi: number;
			units: number[];
			token: number;
			kind: string;
			tokenSource: string;
			codeSource?: string;
		}> = [];
		const tokenEndSrcOffset: number[] = new Array(tokens.length);
		let srcOffset = initialSrcOffset;

		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i];
			const nextToken = tokens[i + 1];
			const tokenStart = renderedLines.length;
			const units: number[] | undefined = includeAnchors ? [] : undefined;
			this.#emittedCode = [];
			const tokenLines = this.#renderToken(token, contentWidth, nextToken?.type, undefined, units);
			const codeTexts = this.#emittedCode.map(code => originalCode.get(code));
			this.#emittedCode = [];
			renderedLines.push(...tokenLines);
			const raw = "raw" in token && typeof token.raw === "string" ? token.raw : "";
			const srcLo = srcOffset;
			srcOffset += Math.max(1, raw.length);
			tokenEndSrcOffset[i] = srcOffset;
			// Units must align 1:1 with rendered lines; semantic copy uses the same
			// token ownership even when viewport anchors are not requested.
			const lineUnits =
				units && units.length === tokenLines.length ? units : new Array<number>(tokenLines.length).fill(0);
			tokenBoundaries.push({
				start: tokenStart,
				end: renderedLines.length,
				srcLo,
				srcHi: srcOffset,
				units: lineUnits,
				token: tokenIndexOffset + i,
				kind: token.type,
				tokenSource: (copyEnabled ? originalAt(i)?.raw : undefined) ?? raw,
				// Code rows of every emitted block map, in order, onto their original lines.
				codeSource:
					codeTexts.length > 0 && codeTexts.every(text => text !== undefined) ? codeTexts.join("\n") : undefined,
			});
		}

		let wrappedLines: string[];
		let wrappedSpans: Array<ViewportAnchorSpan | null> | undefined;
		const tokenEndLine: number[] = new Array(tokens.length);
		const wrappedCopyRows: Array<{
			token: number;
			kind: string;
			/** Row-local source; filled from the fragment (or original code text) below. */
			source: string;
			fragment: string;
			logical: string;
			continuation: boolean;
			joinGap: string;
			tokenSource?: string;
			/** Position of this row among its token's rendered rows. */
			tokenRow: number;
			/** The token's rendered row count, set with `tokenSource` on its last row. */
			tokenRows?: number;
			/** `source` is the row's original-spelling code slice. */
			originalCode?: true;
			codeRow: "open" | "content" | "close" | null;
			ranges?: Array<[number, number]>;
			cellGaps?: string[];
			quoteDepth: number;
			/** Visible column where a code/table row's own content begins on the logical row. */
			rowStart: number;
		} | null> = [];
		// Copy rows exist only while a copying TUI runs; stock renders skip the work.
		const pushCopyRows = (boundary: (typeof tokenBoundaries)[number], line: string, wrapped: string[]): void => {
			if (!copyEnabled) return;
			const logical = stripCopyHints(Bun.stripANSI(line));
			const continued = line.includes(COPY_QUOTE_CONTINUATION_PREFIX);
			const joinGap = copyQuoteGap(line);
			const codeRow = copyCodeRow(line);
			const rowStart = copyRowStartColumn(line);
			// Table ranges are table-local; enclosing quote/list prefixes shift them.
			const ranges = copyTableRanges(line)?.map(([start, end]): [number, number] => [
				start + rowStart,
				end + rowStart,
			]);
			const quoteDepth = copyQuoteDepth(line);
			const cellGaps = copyTableWrap(line);
			for (let wrapIndex = 0; wrapIndex < wrapped.length; wrapIndex++) {
				wrappedCopyRows.push({
					token: boundary.token,
					kind: boundary.kind,
					source: "",
					fragment: stripCopyHints(Bun.stripANSI(wrapped[wrapIndex]!)),
					logical,
					continuation: wrapIndex > 0 || continued,
					joinGap,
					// Filled per token once all of its rows are known.
					tokenRow: 0,
					codeRow,
					ranges,
					cellGaps,
					quoteDepth,
					rowStart,
				});
			}
		};
		if (includeAnchors) {
			wrappedLines = [];
			const spans: Array<ViewportAnchorSpan | null> = [];
			for (let bi = 0; bi < tokenBoundaries.length; bi++) {
				const boundary = tokenBoundaries[bi]!;
				const lo = boundary.srcLo * ANCHOR_SOURCE_SCALE;
				const hi = boundary.srcHi * ANCHOR_SOURCE_SCALE;
				const lineCount = boundary.end - boundary.start;
				const firstWrapped = wrappedLines.length;
				const rowUnit: number[] = [];
				let unitCount = 1;
				for (let li = 0; li < lineCount; li++) {
					const renderedLine = renderedLines[boundary.start + li];
					const unit = boundary.units[li];
					if (unit + 1 > unitCount) unitCount = unit + 1;
					const lineWrapped = TERMINAL.isImageLine(renderedLine)
						? [renderedLine]
						: wrapTextIfNeeded(renderedLine, contentWidth);
					pushCopyRows(boundary, renderedLine, lineWrapped);
					for (const w of lineWrapped) {
						wrappedLines.push(w);
						spans.push(null);
						rowUnit.push(unit);
					}
				}
				const contentRowsByUnit: number[][] = Array.from({ length: unitCount }, () => []);
				for (let j = 0; j < rowUnit.length; j++) {
					const globalIdx = firstWrapped + j;
					const line = wrappedLines[globalIdx];
					if (!TERMINAL.isImageLine(line) && Bun.stripANSI(line).trim().length > 0) {
						contentRowsByUnit[rowUnit[j]].push(globalIdx);
					}
				}
				for (let u = 0; u < unitCount; u++) {
					const unitLo = lo + Math.floor((u * (hi - lo)) / unitCount);
					const unitHi = u === unitCount - 1 ? hi : lo + Math.floor(((u + 1) * (hi - lo)) / unitCount);
					const rows = contentRowsByUnit[u];
					const count = rows.length;
					for (let c = 0; c < count; c++) {
						const start = unitLo + Math.floor((c * (unitHi - unitLo)) / count);
						const end = c === count - 1 ? unitHi : unitLo + Math.floor(((c + 1) * (unitHi - unitLo)) / count);
						spans[rows[c]] = { graphemeStart: start, graphemeEnd: end, cellStart: start, cellEnd: end };
					}
				}
				tokenEndLine[bi] = wrappedLines.length;
			}
			wrappedSpans = spans;
		} else {
			wrappedLines = [];
			for (let bi = 0; bi < tokenBoundaries.length; bi++) {
				const boundary = tokenBoundaries[bi]!;
				for (let lineIndex = boundary.start; lineIndex < boundary.end; lineIndex++) {
					const line = renderedLines[lineIndex]!;
					const lineWrapped = TERMINAL.isImageLine(line) ? [line] : wrapTextIfNeeded(line, contentWidth);
					pushCopyRows(boundary, line, lineWrapped);
					wrappedLines.push(...lineWrapped);
				}
				tokenEndLine[bi] = wrappedLines.length;
			}
		}

		const copyRowsByToken = new Map<number, number[]>();
		for (let index = 0; index < wrappedCopyRows.length; index++) {
			const row = wrappedCopyRows[index];
			if (!row) continue;
			const indexes = copyRowsByToken.get(row.token) ?? [];
			indexes.push(index);
			copyRowsByToken.set(row.token, indexes);
		}
		for (const indexes of copyRowsByToken.values()) {
			const first = wrappedCopyRows[indexes[0]!];
			if (!first) continue;
			const boundary = tokenBoundaries[first.token - tokenIndexOffset]!;
			let logical = "";
			let cursor = 0;
			let codeLine = -1;
			const originalCodeLines = (boundary.codeSource ?? "").split("\n");
			let original = "";
			let display = "";
			let codeOriginalCursor = 0;
			let codeDisplayCursor = 0;
			for (const [position, index] of indexes.entries()) {
				const row = wrappedCopyRows[index];
				if (!row) continue;
				row.tokenRow = position;
				if (!row.continuation) {
					if (row.codeRow === "content") {
						codeLine += 1;
						original = originalCodeLines[codeLine] ?? "";
						display = replaceTabs(original);
						codeOriginalCursor = 0;
						codeDisplayCursor = 0;
					}
					logical = row.logical;
					cursor = 0;
					row.joinGap = "";
				} else {
					const at = logical.indexOf(row.fragment, cursor);
					if (!row.joinGap) row.joinGap = at < 0 ? "" : logical.slice(cursor, at);
				}
				const at = logical.indexOf(row.fragment, cursor);
				if (at >= 0) cursor = at + row.fragment.length;
				// Row metadata stays row-local: a wrapped paragraph must not replicate
				// its complete logical line into every APC payload, and a growing token
				// must not change rows that are already painted.
				row.source = row.fragment;
				if (row.codeRow === "content" && boundary.codeSource !== undefined) {
					// A wrapped nested code row repeats its quote borders before the code text.
					const visible = row.continuation
						? row.fragment.slice(row.quoteDepth * visibleWidth(`${this.#theme.symbols.quoteBorder} `))
						: row.fragment.slice(row.rowStart + this.#codeBlockIndent);
					const start = display.indexOf(visible, codeDisplayCursor);
					if (start >= 0) {
						let originalStart = codeOriginalCursor;
						let displayOffset = codeDisplayCursor;
						while (originalStart < original.length && displayOffset < start) {
							displayOffset += original[originalStart] === "\t" ? getIndentation() : 1;
							originalStart++;
						}
						let originalEnd = originalStart;
						while (originalEnd < original.length && displayOffset < start + visible.length) {
							displayOffset += original[originalEnd] === "\t" ? getIndentation() : 1;
							originalEnd++;
						}
						if (row.continuation) row.joinGap = original.slice(codeOriginalCursor, originalStart);
						row.source = original.slice(originalStart, originalEnd);
						row.originalCode = true;
						codeOriginalCursor = originalEnd;
						codeDisplayCursor = displayOffset;
					}
				}
				// The whole-token source rides on the token's last row. It is attached while
				// streaming too: only the growing tail token's last row changes per delta,
				// and ending the stream leaves already-painted rows byte-identical.
				// The row count rides with it, so earlier rows stay stable as the token grows.
				if (index === indexes[indexes.length - 1]) {
					row.tokenSource = boundary.tokenSource;
					row.tokenRows = indexes.length;
				}
			}
		}

		// Add margins and background to each wrapped line
		const leftMargin = padding(this.#paddingX);
		const rightMargin = padding(this.#paddingX);
		const marginWidth = leftMargin.length + rightMargin.length;
		const bgFn = this.#defaultTextStyle?.bgColor;
		const contentLines: string[] = [];
		let quoteBorderWidth: number | undefined;

		for (let index = 0; index < wrappedLines.length; index++) {
			const line = wrappedLines[index]!;
			// Image lines must be output raw - no margins or background.
			if (TERMINAL.isImageLine(line)) {
				contentLines.push(line);
				continue;
			}

			// Renderer hints never leave the component; the row annotation sits
			// before the right margin/padding so callers' trimEnd() still trims it.
			const content = stripCopyHints(line);
			const measured = visibleWidth(content);
			const copy = wrappedCopyRows[index];
			if (copy && copy.quoteDepth > 0 && quoteBorderWidth === undefined) {
				quoteBorderWidth = visibleWidth(`${this.#theme.symbols.quoteBorder} `);
			}
			const annotated = copy
				? annotateCopyRow(annotateCopyOrigin(content), CACHED_COPY_SOURCE_ID, {
						token: copy.token,
						kind: copy.kind,
						source: copy.source,
						...(copy.tokenSource === undefined ? {} : { tokenSource: copy.tokenSource }),
						tokenRow: copy.tokenRow,
						...(copy.tokenRows === undefined ? {} : { tokenRows: copy.tokenRows }),
						...(copy.originalCode ? { originalCode: true } : {}),
						joinGap: copy.joinGap,
						contentStart: 0,
						contentEnd: measured,
						continuation: copy.continuation,
						prefixColumns:
							copy.codeRow === "content" && !copy.continuation
								? copy.rowStart + this.#codeBlockIndent
								: copy.quoteDepth > 0
									? copy.quoteDepth * (quoteBorderWidth ?? 0)
									: 0,
						fence: copy.codeRow === "open" || copy.codeRow === "close",
						quoteDepth: copy.quoteDepth,
						...(copy.ranges === undefined ? {} : { ranges: copy.ranges }),
						...(copy.cellGaps === undefined ? {} : { cellGaps: copy.cellGaps }),
					})
				: content;
			const lineWithMargins = leftMargin + annotated + rightMargin;
			const paddedLine = lineWithMargins + padding(Math.max(0, width - (measured + marginWidth)));
			contentLines.push(bgFn ? bgFn(paddedLine) : paddedLine);
		}

		return { contentLines, wrappedSpans, tokenEndLine, tokenEndSrcOffset };
	}

	renderWithViewportAnchorSource(
		width: number,
		source: { id: string },
	): {
		lines: string[];
		anchors: Array<({ id: string } & ViewportAnchorSpan) | null>;
	} {
		const { lines, spans } = this.#render(width, true);
		if (!spans) throw new Error("Viewport anchor source render completed without row spans");
		return {
			lines,
			anchors: spans.map(span => (span ? { id: source.id, ...span } : null)),
		};
	}

	/**
	 * Apply default text style to a string.
	 * This is the base styling applied to all text content.
	 * NOTE: Background color is NOT applied here - it's applied at the padding stage
	 * to ensure it extends to the full line width.
	 */
	#applyDefaultStyle(text: string): string {
		if (!this.#defaultTextStyle) {
			return text;
		}

		let styled = text;

		// Apply foreground color (NOT background - that's applied at padding stage)
		if (this.#defaultTextStyle.color) {
			styled = this.#defaultTextStyle.color(styled);
		}

		// Apply text decorations using this.#theme
		if (this.#defaultTextStyle.bold) {
			styled = this.#theme.bold(styled);
		}
		if (this.#defaultTextStyle.italic) {
			styled = this.#theme.italic(styled);
		}
		if (this.#defaultTextStyle.strikethrough) {
			styled = this.#theme.strikethrough(styled);
		}
		if (this.#defaultTextStyle.underline) {
			styled = this.#theme.underline(styled);
		}

		return styled;
	}

	#getDefaultStylePrefix(): string {
		if (!this.#defaultTextStyle) {
			return "";
		}

		if (this.#defaultStylePrefix !== undefined) {
			return this.#defaultStylePrefix;
		}

		const sentinel = "\u0000";
		let styled = sentinel;

		if (this.#defaultTextStyle.color) {
			styled = this.#defaultTextStyle.color(styled);
		}

		if (this.#defaultTextStyle.bold) {
			styled = this.#theme.bold(styled);
		}
		if (this.#defaultTextStyle.italic) {
			styled = this.#theme.italic(styled);
		}
		if (this.#defaultTextStyle.strikethrough) {
			styled = this.#theme.strikethrough(styled);
		}
		if (this.#defaultTextStyle.underline) {
			styled = this.#theme.underline(styled);
		}

		const sentinelIndex = styled.indexOf(sentinel);
		this.#defaultStylePrefix = sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
		return this.#defaultStylePrefix;
	}

	#getStylePrefix(styleFn: (text: string) => string): string {
		const sentinel = "\u0000";
		const styled = styleFn(sentinel);
		const sentinelIndex = styled.indexOf(sentinel);
		return sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
	}

	#getDefaultInlineStyleContext(): InlineStyleContext {
		return {
			applyText: (text: string) => this.#applyDefaultStyle(text),
			stylePrefix: this.#getDefaultStylePrefix(),
		};
	}

	#renderToken(
		token: Token,
		width: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
		units?: number[],
		allowSvgFigure = true,
	): string[] {
		const lines: string[] = [];

		switch (token.type) {
			case "heading": {
				const headingLevel = token.depth;
				const headingPrefix = `${"#".repeat(headingLevel)} `;
				const headingText = this.#renderInlineTokens(token.tokens || [], styleContext);
				let styledHeading: string;
				if (headingLevel === 1) {
					styledHeading = this.#theme.heading(this.#theme.bold(this.#theme.underline(headingText)));
				} else if (headingLevel === 2) {
					styledHeading = this.#theme.heading(this.#theme.bold(headingText));
				} else {
					styledHeading = this.#theme.heading(this.#theme.bold(headingPrefix + headingText));
				}
				lines.push(styledHeading);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after headings (unless space token follows)
				}
				break;
			}

			case "paragraph": {
				const paragraphText = this.#renderInlineTokens(token.tokens || [], styleContext);
				lines.push(paragraphText);
				// Don't add spacing if next token is space or list
				if (nextTokenType && nextTokenType !== "list" && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "code": {
				// Handle mermaid diagrams with ASCII rendering when available
				if (token.lang === "mermaid" && this.#theme.resolveMermaidAscii) {
					const ascii = this.#theme.resolveMermaidAscii(token.text);

					if (ascii) {
						for (const asciiLine of Bun.stripANSI(ascii).split("\n")) {
							lines.push(asciiLine);
						}
						if (nextTokenType && nextTokenType !== "space") {
							lines.push("");
						}
						break;
					}
				}

				// Handle SVG figures when available. Marked keeps the complete info
				// string in token.lang, so match its normalized language token.
				const language = token.lang?.trim().split(/[ \t]/, 1)[0]?.toLowerCase();
				if (allowSvgFigure && language === "svg" && this.#theme.resolveSvgFigure) {
					const figure = this.#resolveDynamicFigure(token.text, isClosedSvgFence(token.raw), width);
					if (figure) {
						// SVG figures are components that render directly
						const figureLines = figure.render(width);
						lines.push(...figureLines);
						if (nextTokenType && nextTokenType !== "space") {
							lines.push("");
						}
						break;
					}
				}

				const codeIndent = padding(this.#codeBlockIndent);
				this.#emitCodeBlock(lines, token, token.text, token.lang || "", codeIndent);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after code blocks (unless space token follows)
				}
				break;
			}

			case "list": {
				const listLines = this.#renderList(token as ListToken, 0, styleContext, units);
				lines.push(...listLines);
				// Don't add spacing after lists if a space token follows
				// (the space token will handle it)
				break;
			}

			case "table": {
				const tableLines = this.#renderTable(token as TableToken, width, nextTokenType, styleContext, units);
				lines.push(...tableLines);
				break;
			}

			case "blockquote": {
				const quoteStyle = (text: string) => this.#theme.quote(this.#theme.italic(text));
				const quoteStylePrefix = this.#getStylePrefix(quoteStyle);
				const applyQuoteStyle = (line: string): string => {
					if (!quoteStylePrefix) {
						return quoteStyle(line);
					}

					const lineWithReappliedStyle = line.replace(/\x1b\[0m/g, `\x1b[0m${quoteStylePrefix}`);
					return quoteStyle(lineWithReappliedStyle);
				};

				// Blockquotes contain block-level tokens (paragraph, list, code, etc.), so render
				// children recursively and keep default message styling out of nested content.
				const quoteInlineStyleContext: InlineStyleContext = {
					applyText: (text: string) => text,
					stylePrefix: "",
				};
				const quoteContentWidth = Math.max(1, width - 2);
				const quoteTokens = token.tokens || [];
				const renderedQuoteLines: string[] = [];
				// Track which source child block produced each rendered quote line so the
				// anchor band can be numbered over width-invariant child units rather than
				// the width-dependent count of wrapped quote lines.
				const quoteLineUnit: number[] = [];

				for (let i = 0; i < quoteTokens.length; i++) {
					const quoteToken = quoteTokens[i];
					const nextQuoteToken = quoteTokens[i + 1];
					const childLines = this.#renderToken(
						quoteToken,
						quoteContentWidth,
						nextQuoteToken?.type,
						quoteInlineStyleContext,
						undefined,
						false,
					);
					for (let c = 0; c < childLines.length; c++) quoteLineUnit.push(i);
					renderedQuoteLines.push(...childLines);
				}

				while (renderedQuoteLines.length > 0 && renderedQuoteLines[renderedQuoteLines.length - 1] === "") {
					renderedQuoteLines.pop();
					quoteLineUnit.pop();
				}

				for (let q = 0; q < renderedQuoteLines.length; q++) {
					const styledLine = applyQuoteStyle(renderedQuoteLines[q]);
					// Every wrapped part of a code row is a code row; wrapping would leave
					// the trailing hint on the last part only.
					const codeRow = copyCodeRow(styledLine);
					const codeRowHint = codeRow ? `${COPY_CODE_ROW_PREFIX}${codeRow}\x1b\\` : "";
					const wrappedLines = wrapTextIfNeeded(
						codeRow ? stripCopyCodeRow(styledLine) : styledLine,
						quoteContentWidth,
					);
					const quoteLogical = Bun.stripANSI(styledLine);
					let quoteCursor = 0;
					for (let quoteWrapIndex = 0; quoteWrapIndex < wrappedLines.length; quoteWrapIndex++) {
						const wrappedLine = wrappedLines[quoteWrapIndex]!;
						const fragment = Bun.stripANSI(wrappedLine);
						const at = quoteLogical.indexOf(fragment, quoteCursor);
						const gap = at < 0 ? "" : quoteLogical.slice(quoteCursor, at);
						if (at >= 0) quoteCursor = at + fragment.length;
						lines.push(
							this.#theme.quoteBorder(`${this.#theme.symbols.quoteBorder} `) +
								stripCopyQuoteDepth(wrappedLine) +
								codeRowHint +
								(quoteWrapIndex > 0
									? `${COPY_QUOTE_CONTINUATION_PREFIX}${encodeURIComponent(gap.toWellFormed())}\x1b\\`
									: "") +
								`${COPY_QUOTE_DEPTH_PREFIX}${copyQuoteDepth(styledLine) + 1}\x1b\\`,
						);
						units?.push(quoteLineUnit[q]);
					}
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after blockquotes (unless space token follows)
					units?.push(quoteTokens.length > 0 ? quoteTokens.length - 1 : 0);
				}
				break;
			}

			case "hr":
				lines.push(this.#theme.hr(this.#theme.symbols.hrChar.repeat(Math.min(width, 80))));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after horizontal rules (unless space token follows)
				}
				break;

			case "html": {
				// HTML comments are invisible markup (React/SSR text separators often emit "<!-- -->").
				// Keep other HTML-like model text visible as plain terminal text.
				const visibleHtml = "raw" in token && typeof token.raw === "string" ? stripHtmlComments(token.raw) : "";
				if (visibleHtml.trim().length > 0) {
					lines.push(this.#applyDefaultStyle(visibleHtml.trim()));
				}
				break;
			}

			case "space":
				// Space tokens represent blank lines in markdown
				lines.push("");
				break;

			default:
				// Handle any other token types as plain text
				if ("text" in token && typeof token.text === "string") {
					lines.push(token.text);
				}
		}

		// Anchor units: lines a token emitted without an explicit unit (simple
		// single-unit tokens, trailing spacing) inherit the last unit, default 0.
		if (units) while (units.length < lines.length) units.push(units.length ? units[units.length - 1] : 0);
		return lines;
	}

	#renderInlineTokens(tokens: Token[], styleContext?: InlineStyleContext): string {
		let result = "";
		const resolvedStyleContext = styleContext ?? this.#getDefaultInlineStyleContext();
		const { applyText, stylePrefix } = resolvedStyleContext;
		const applyTextWithNewlines = (text: string): string => {
			const segments: string[] = text.split("\n");
			return segments.map((segment: string) => applyText(segment)).join("\n");
		};

		for (const token of tokens) {
			switch (token.type) {
				case "text":
					// Text tokens in list items can have nested tokens for inline formatting
					if (token.tokens && token.tokens.length > 0) {
						result += this.#renderInlineTokens(token.tokens, resolvedStyleContext);
					} else {
						result += applyTextWithNewlines(token.text);
					}
					break;

				case "paragraph":
					// Paragraph tokens contain nested inline tokens
					result += this.#renderInlineTokens(token.tokens || [], resolvedStyleContext);
					break;

				case "strong": {
					const boldContent = this.#renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.#theme.bold(boldContent) + stylePrefix;
					break;
				}

				case "em": {
					const italicContent = this.#renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.#theme.italic(italicContent) + stylePrefix;
					break;
				}

				case "codespan":
					result += this.#theme.code(token.text) + stylePrefix;
					break;

				case "link": {
					const linkText = this.#renderInlineTokens(token.tokens || [], resolvedStyleContext);
					const styledLinkText = this.#theme.link(this.#theme.underline(linkText));
					const clickableLinkText = formatHyperlink(styledLinkText, token.href);
					// If link text matches href, only show the link once
					// Compare raw text (token.text) not styled text (linkText) since linkText has ANSI codes
					// For mailto: links, strip the prefix before comparing (autolinked emails have
					// text="foo@bar.com" but href="mailto:foo@bar.com")
					const hrefForComparison = token.href.startsWith("mailto:") ? token.href.slice(7) : token.href;
					if (token.text === token.href || token.text === hrefForComparison)
						result += clickableLinkText + stylePrefix;
					else {
						const styledLinkUrl = this.#theme.linkUrl(` (${token.href})`);
						result += clickableLinkText + formatHyperlink(styledLinkUrl, token.href) + stylePrefix;
					}
					break;
				}

				case "br":
					result += "\n";
					break;

				case "del": {
					const delContent = this.#renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.#theme.strikethrough(delContent) + stylePrefix;
					break;
				}

				case "html": {
					// HTML comments are markup-only separators; keep other inline HTML visible as text.
					const visibleHtml = "raw" in token && typeof token.raw === "string" ? stripHtmlComments(token.raw) : "";
					if (visibleHtml.trim().length > 0) {
						result += applyTextWithNewlines(visibleHtml);
					}
					break;
				}

				default:
					// Handle any other inline token types as plain text
					if ("text" in token && typeof token.text === "string") {
						result += applyTextWithNewlines(token.text);
					}
			}
		}

		// Strip dangling re-opened-default SGR prefix left over from the last inline
		// token (strong/em/codespan/link/del/etc.) so the emitted line self-terminates
		// at its last styled segment instead of carrying an unmatched SGR open into
		// the next line. Matches upstream behavior.
		while (stylePrefix && result.endsWith(stylePrefix)) {
			result = result.slice(0, -stylePrefix.length);
		}

		return result;
	}

	/**
	 * Render a list with proper nesting support
	 */
	#renderList(token: ListToken, depth: number, styleContext?: InlineStyleContext, units?: number[]): string[] {
		const lines: string[] = [];
		const indent = "  ".repeat(depth);
		// Use the list's start property (defaults to 1 for ordered lists)
		const startNumber = token.start ?? 1;

		for (let i = 0; i < token.items.length; i++) {
			const item = token.items[i];
			const bullet = token.ordered ? `${startNumber + i}. ` : "- ";

			// Process item tokens to handle nested lists
			const itemLines = this.#renderListItem(item.tokens || [], depth, styleContext);

			if (itemLines.length > 0) {
				// First line - check if it's a nested list
				// A nested list will start with indent (spaces) followed by cyan bullet
				const firstLine = itemLines[0];
				const isNestedList = /^\s+\x1b\[36m[-\d]/.test(firstLine); // starts with spaces + cyan + bullet char

				if (isNestedList) {
					// This is a nested list, just add it as-is (already has full indent)
					lines.push(firstLine);
				} else {
					// Regular text content - add indent and bullet
					lines.push(indent + this.#theme.listBullet(bullet) + firstLine);
				}

				// Rest of the lines
				for (let j = 1; j < itemLines.length; j++) {
					const line = itemLines[j];
					const isNestedListLine = /^\s+\x1b\[36m[-\d]/.test(line); // starts with spaces + cyan + bullet char

					if (isNestedListLine) {
						// Nested list line - already has full indent
						lines.push(line);
					} else {
						// Regular content - add parent indent + 2 spaces for continuation
						lines.push(`${indent}  ${line}`);
					}
				}
			} else {
				lines.push(indent + this.#theme.listBullet(bullet));
			}
			// Anchor units: every rendered line of this top-level item (including any
			// nested list lines) belongs to one width-invariant unit — the item index.
			if (units) while (units.length < lines.length) units.push(i);
		}

		return lines;
	}

	/**
	 * Render list item tokens, handling nested lists
	 * Returns lines WITHOUT the parent indent (renderList will add it)
	 */
	#renderListItem(tokens: Token[], parentDepth: number, styleContext?: InlineStyleContext): string[] {
		const lines: string[] = [];

		for (const token of tokens) {
			if (token.type === "list") {
				// Nested list - render with one additional indent level
				// These lines will have their own indent, so we just add them as-is
				const nestedLines = this.#renderList(token as ListToken, parentDepth + 1, styleContext);
				lines.push(...nestedLines);
			} else if (token.type === "text") {
				// Text content (may have inline tokens)
				const text =
					token.tokens && token.tokens.length > 0
						? this.#renderInlineTokens(token.tokens, styleContext)
						: token.text || "";
				lines.push(text);
			} else if (token.type === "paragraph") {
				// Paragraph in list item
				const text = this.#renderInlineTokens(token.tokens || [], styleContext);
				lines.push(text);
			} else if (token.type === "code") {
				// Code block in list item
				const codeIndent = padding(this.#codeBlockIndent);
				this.#emitCodeBlock(lines, token, token.text, token.lang || "", codeIndent);
			} else {
				// Other token types - try to render as inline
				const text = this.#renderInlineTokens([token], styleContext);
				if (text) {
					lines.push(text);
				}
			}
		}

		return lines;
	}

	/**
	 * Get the visible width of the longest word in a string.
	 */
	#getLongestWordWidth(text: string, maxWidth?: number): number {
		const words = text.split(/\s+/).filter(word => word.length > 0);
		let longest = 0;
		for (const word of words) {
			longest = Math.max(longest, visibleWidth(word));
		}
		if (maxWidth === undefined) {
			return longest;
		}
		return Math.min(longest, maxWidth);
	}

	/**
	 * Wrap a table cell to fit into a column.
	 *
	 * Delegates to wrapTextWithAnsi() so ANSI codes + long tokens are handled
	 * consistently with the rest of the renderer.
	 */
	#wrapCellText(text: string, maxWidth: number): string[] {
		return wrapTextIfNeeded(text, Math.max(1, maxWidth));
	}

	/**
	 * Copy hint for physical row `lineIdx` of a wrapped table row: per cell, the
	 * cell text the soft wrap removed before this row's fragment. The first row
	 * of a table row (and every row of a stock render) gets none.
	 */
	#tableWrapHint(cellTexts: string[], cellLines: string[][], lineIdx: number): string {
		if (lineIdx === 0 || !copyAnnotationsEnabled()) return "";
		const gaps = cellTexts.map((text, cell) => {
			const logical = Bun.stripANSI(text);
			let cursor = 0;
			let gap = "";
			for (const [index, line] of (cellLines[cell] ?? []).slice(0, lineIdx + 1).entries()) {
				const fragment = Bun.stripANSI(line);
				const at = logical.indexOf(fragment, cursor);
				if (index === lineIdx) gap = at < 0 ? "" : logical.slice(cursor, at);
				if (at >= 0) cursor = at + fragment.length;
			}
			return gap.toWellFormed();
		});
		return `${COPY_TABLE_WRAP_PREFIX}${encodeURIComponent(JSON.stringify(gaps))}\x1b\\`;
	}

	/**
	 * Render a table with width-aware cell wrapping.
	 * Cells that don't fit are wrapped to multiple lines.
	 */
	#renderTable(
		token: TableToken,
		availableWidth: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
		units?: number[],
	): string[] {
		const lines: string[] = [];
		const numCols = token.header.length;

		if (numCols === 0) {
			return lines;
		}

		// Calculate border overhead: "│ " + (n-1) * " │ " + " │"
		// = 2 + (n-1) * 3 + 2 = 3n + 1
		const borderOverhead = 3 * numCols + 1;
		const availableForCells = availableWidth - borderOverhead;
		if (availableForCells < numCols) {
			// Too narrow to render a stable table. Fall back to raw markdown.
			const fallbackLines = token.raw ? wrapTextWithAnsi(token.raw, availableWidth) : [];
			if (nextTokenType && nextTokenType !== "space") {
				fallbackLines.push("");
			}
			return fallbackLines;
		}

		const maxUnbrokenWordWidth = 30;

		// Calculate natural column widths (what each column needs without constraints)
		const naturalWidths: number[] = [];
		const minWordWidths: number[] = [];
		for (let i = 0; i < numCols; i++) {
			const headerText = this.#renderInlineTokens(token.header[i].tokens || [], styleContext);
			naturalWidths[i] = visibleWidth(headerText);
			minWordWidths[i] = Math.max(1, this.#getLongestWordWidth(headerText, maxUnbrokenWordWidth));
		}
		for (const row of token.rows) {
			for (let i = 0; i < row.length; i++) {
				const cellText = this.#renderInlineTokens(row[i].tokens || [], styleContext);
				naturalWidths[i] = Math.max(naturalWidths[i] || 0, visibleWidth(cellText));
				minWordWidths[i] = Math.max(
					minWordWidths[i] || 1,
					this.#getLongestWordWidth(cellText, maxUnbrokenWordWidth),
				);
			}
		}

		let minColumnWidths = minWordWidths;
		let minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);

		if (minCellsWidth > availableForCells) {
			minColumnWidths = new Array(numCols).fill(1);
			const remaining = availableForCells - numCols;

			if (remaining > 0) {
				const totalWeight = minWordWidths.reduce((total, width) => total + Math.max(0, width - 1), 0);
				const growth = minWordWidths.map(width => {
					const weight = Math.max(0, width - 1);
					return totalWeight > 0 ? Math.floor((weight / totalWeight) * remaining) : 0;
				});

				for (let i = 0; i < numCols; i++) {
					minColumnWidths[i] += growth[i] ?? 0;
				}

				const allocated = growth.reduce((total, width) => total + width, 0);
				let leftover = remaining - allocated;
				for (let i = 0; leftover > 0 && i < numCols; i++) {
					minColumnWidths[i]++;
					leftover--;
				}
			}

			minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);
		}

		// Calculate column widths that fit within available width
		const totalNaturalWidth = naturalWidths.reduce((a, b) => a + b, 0) + borderOverhead;
		let columnWidths: number[];

		if (totalNaturalWidth <= availableWidth) {
			// Everything fits naturally
			columnWidths = naturalWidths.map((width, index) => Math.max(width, minColumnWidths[index]));
		} else {
			// Need to shrink columns to fit
			const totalGrowPotential = naturalWidths.reduce((total, width, index) => {
				return total + Math.max(0, width - minColumnWidths[index]);
			}, 0);
			const extraWidth = Math.max(0, availableForCells - minCellsWidth);
			columnWidths = minColumnWidths.map((minWidth, index) => {
				const naturalWidth = naturalWidths[index];
				const minWidthDelta = Math.max(0, naturalWidth - minWidth);
				let grow = 0;
				if (totalGrowPotential > 0) {
					grow = Math.floor((minWidthDelta / totalGrowPotential) * extraWidth);
				}
				return minWidth + grow;
			});

			// Adjust for rounding errors - distribute remaining space
			const allocated = columnWidths.reduce((a, b) => a + b, 0);
			let remaining = availableForCells - allocated;
			while (remaining > 0) {
				let grew = false;
				for (let i = 0; i < numCols && remaining > 0; i++) {
					if (columnWidths[i] < naturalWidths[i]) {
						columnWidths[i]++;
						remaining--;
						grew = true;
					}
				}
				if (!grew) {
					break;
				}
			}
		}

		const t = this.#theme.symbols.table;
		const h = t.horizontal;
		const v = t.vertical;

		// Render top border
		const topBorderCells = columnWidths.map(w => h.repeat(w));
		lines.push(
			`${t.topLeft}${h}${topBorderCells.join(`${h}${t.teeDown}${h}`)}${h}${t.topRight}${COPY_TABLE_RANGES_PREFIX}-\x1b\\`,
		);

		// Render header with wrapping
		const headerCellTexts = token.header.map(cell => this.#renderInlineTokens(cell.tokens || [], styleContext));
		const headerCellLines: string[][] = headerCellTexts.map((text, i) => this.#wrapCellText(text, columnWidths[i]));
		const headerLineCount = Math.max(...headerCellLines.map(c => c.length));

		for (let lineIdx = 0; lineIdx < headerLineCount; lineIdx++) {
			const rowParts = headerCellLines.map((cellLines, colIdx) => {
				const text = cellLines[lineIdx] || "";
				const padded = text + padding(Math.max(0, columnWidths[colIdx] - visibleWidth(text)));
				return this.#theme.bold(padded);
			});
			const tableLine = `${v} ${rowParts.join(` ${v} `)} ${v}`;
			let tableColumn = 2;
			const tableRanges = rowParts.map(part => {
				const start = tableColumn;
				tableColumn += visibleWidth(part);
				const range: [number, number] = [start, tableColumn];
				tableColumn += 3;
				return range;
			});
			lines.push(
				`${COPY_ROW_START}${tableLine}${COPY_TABLE_RANGES_PREFIX}${tableRanges.map(range => range.join("-")).join(",")}\x1b\\${this.#tableWrapHint(headerCellTexts, headerCellLines, lineIdx)}`,
			);
		}

		// Render separator
		const separatorCells = columnWidths.map(w => h.repeat(w));
		const separatorLine = `${t.teeRight}${h}${separatorCells.join(`${h}${t.cross}${h}`)}${h}${t.teeLeft}${COPY_TABLE_RANGES_PREFIX}-\x1b\\`;
		lines.push(separatorLine);
		// Anchor units: the whole header block (top border + header rows + separator)
		// is unit 0; each source data row is its own width-invariant unit below.
		if (units) while (units.length < lines.length) units.push(0);

		// Render rows with wrapping
		for (let rowIndex = 0; rowIndex < token.rows.length; rowIndex++) {
			const row = token.rows[rowIndex];
			const rowCellTexts = row.map(cell => this.#renderInlineTokens(cell.tokens || [], styleContext));
			const rowCellLines: string[][] = rowCellTexts.map((text, i) => this.#wrapCellText(text, columnWidths[i]));
			const rowLineCount = Math.max(...rowCellLines.map(c => c.length));

			for (let lineIdx = 0; lineIdx < rowLineCount; lineIdx++) {
				const rowParts = rowCellLines.map((cellLines, colIdx) => {
					const text = cellLines[lineIdx] || "";
					return text + padding(Math.max(0, columnWidths[colIdx] - visibleWidth(text)));
				});
				const tableLine = `${v} ${rowParts.join(` ${v} `)} ${v}`;
				let tableColumn = 2;
				const tableRanges = rowParts.map(part => {
					const start = tableColumn;
					tableColumn += visibleWidth(part);
					const range: [number, number] = [start, tableColumn];
					tableColumn += 3;
					return range;
				});
				lines.push(
					`${COPY_ROW_START}${tableLine}${COPY_TABLE_RANGES_PREFIX}${tableRanges.map(range => range.join("-")).join(",")}\x1b\\${this.#tableWrapHint(rowCellTexts, rowCellLines, lineIdx)}`,
				);
			}

			if (rowIndex < token.rows.length - 1) {
				lines.push(separatorLine);
			}
			if (units) while (units.length < lines.length) units.push(rowIndex + 1);
		}

		// Render bottom border
		const bottomBorderCells = columnWidths.map(w => h.repeat(w));
		lines.push(
			`${t.bottomLeft}${h}${bottomBorderCells.join(`${h}${t.teeUp}${h}`)}${h}${t.bottomRight}${COPY_TABLE_RANGES_PREFIX}-\x1b\\`,
		);

		if (nextTokenType && nextTokenType !== "space") {
			lines.push(""); // Add spacing after table
		}
		if (units) while (units.length < lines.length) units.push(token.rows.length);
		return lines;
	}
}

/**
 * Render inline markdown (bold, italic, code, links, strikethrough) to a styled string.
 * Unlike the full Markdown component, this produces a single line with no block-level elements.
 */
export function renderInlineMarkdown(text: string, mdTheme: MarkdownTheme, baseColor?: (t: string) => string): string {
	// Guard against undefined/null during streaming — partial JSON can leave fields unpopulated.
	if (typeof text !== "string") return (baseColor ?? (t => t))(text != null ? String(text) : "");
	const tokens = marked.lexer(sanitizeMarkdownSource(text));
	const applyText = baseColor ?? ((t: string) => t);
	let result = "";
	for (const token of tokens) {
		if (token.type === "paragraph" && token.tokens) {
			result += renderInlineTokens(token.tokens, mdTheme, applyText);
		} else if (token.type === "list") {
			result += token.items
				.map((item: Tokens.ListItem, index: number) => {
					const prefix = token.ordered ? `${(token.start || 1) + index}. ` : "• ";
					const content = item.tokens ? renderInlineTokens(item.tokens, mdTheme, applyText) : applyText(item.text);
					return `${applyText(prefix)}${content}`;
				})
				.join(applyText(" "));
		} else if (token.type === "html" && "raw" in token && typeof token.raw === "string") {
			const visibleHtml = stripHtmlComments(token.raw);
			if (visibleHtml.trim().length > 0) {
				result += applyText(visibleHtml);
			}
		} else if ("text" in token && typeof token.text === "string") {
			result += applyText(token.text);
		}
	}
	return result;
}

function renderInlineTokens(tokens: Token[], mdTheme: MarkdownTheme, applyText: (t: string) => string): string {
	let result = "";
	const styleReset = applyText("");
	for (const token of tokens) {
		switch (token.type) {
			case "text":
				if (token.tokens && token.tokens.length > 0) {
					result += renderInlineTokens(token.tokens, mdTheme, applyText);
				} else {
					result += applyText(token.text);
				}
				break;
			case "strong":
				result += mdTheme.bold(renderInlineTokens(token.tokens || [], mdTheme, applyText)) + styleReset;
				break;
			case "em":
				result += mdTheme.italic(renderInlineTokens(token.tokens || [], mdTheme, applyText)) + styleReset;
				break;
			case "codespan":
				result += mdTheme.code(token.text) + styleReset;
				break;
			case "del":
				result += mdTheme.strikethrough(renderInlineTokens(token.tokens || [], mdTheme, applyText)) + styleReset;
				break;
			case "link": {
				const linkText = renderInlineTokens(token.tokens || [], mdTheme, applyText);
				result += mdTheme.link(mdTheme.underline(linkText)) + styleReset;
				break;
			}
			case "html": {
				const visibleHtml = "raw" in token && typeof token.raw === "string" ? stripHtmlComments(token.raw) : "";
				if (visibleHtml.trim().length > 0) {
					result += applyText(visibleHtml);
				}
				break;
			}
			default:
				if ("text" in token && typeof token.text === "string") {
					result += applyText(token.text);
				}
				break;
		}
	}
	return result;
}
