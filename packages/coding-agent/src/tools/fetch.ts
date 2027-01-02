import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolResult } from "@gajae-code/agent-core";
import type { ImageContent, TextContent } from "@gajae-code/ai/core";
import type { htmlToMarkdown as htmlToMarkdownFn } from "@gajae-code/natives";
import { type Component, Text } from "@gajae-code/tui";
import { ptree, truncate } from "@gajae-code/utils";
import type { Settings } from "../config/settings";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import { type Theme, theme } from "../modes/theme/theme";
import type { ToolSession } from "../sdk";
import type { AgentStorage } from "../session/agent-storage";
import { escapeUntrustedContent, wrapUntrustedContent } from "../session/messages";
import {
	artifactSaveFailureText,
	awaitBoundedArtifactOperation,
	DEFAULT_ARTIFACT_MAX_BYTES,
	DEFAULT_MAX_BYTES,
	maskActiveMultilineSecretFragments,
	maskActiveSecretsForArtifact,
	type TruncationDirection,
	type TruncationResult,
	truncateContent,
} from "../session/streaming-output";
import { CachedOutputBlock } from "../tui/output-block";
import { renderStatusLine } from "../tui/status-line";
import { rasterizeSvgInputBytes } from "../utils/image-loading";
import { formatDimensionNote, resizeImage } from "../utils/image-resize";
import { parseHtmlLazy } from "../utils/linkedom";
import { INSANE_NOTES } from "../web/insane/bridge";
import { validatePublicHttpUrl } from "../web/insane/url-guard";
import {
	finalizeOutput,
	loadPage,
	looksLikeHtml,
	MAX_OUTPUT_CHARS,
	type RenderResult,
	type SpecialHandler,
} from "../web/scrapers/types";
import { convertWithMarkit, fetchBinary } from "../web/scrapers/utils";
import { captureToolArtifactOwner } from "./artifact-owner";
import { applyListLimit } from "./list-limit";
import { formatStyledArtifactReference, hasTruncatedOutput, type OutputMeta } from "./output-meta";
import { formatExpandHint, getDomain, replaceTabs } from "./render-utils";
import { ToolAbortError, ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout } from "./tool-timeouts";

type NativeHtmlBindings = { htmlToMarkdown: typeof htmlToMarkdownFn };
let nativeHtmlBindings: NativeHtmlBindings | undefined;
let specialHandlersCache: SpecialHandler[] | undefined;

function getSpecialHandlers(): SpecialHandler[] {
	specialHandlersCache ??= (require("../web/scrapers") as { specialHandlers: SpecialHandler[] }).specialHandlers;
	return specialHandlersCache;
}

/**
 * Lazy native access for HTML conversion. The module is cached, never the
 * function: binding the export once would freeze the first-seen implementation
 * for the process.
 */
function nativeHtml(): NativeHtmlBindings {
	nativeHtmlBindings ??= require("@gajae-code/natives") as NativeHtmlBindings;
	return nativeHtmlBindings;
}

// =============================================================================
// Types and Constants
// =============================================================================

const FETCH_DEFAULT_MAX_LINES = 300;
// Convertible document types handled by markit.
const CONVERTIBLE_MIMES = new Set([
	"application/pdf",
	"application/x-pdf",
	"application/msword",
	"application/vnd.ms-powerpoint",
	"application/vnd.ms-excel",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	"application/rtf",
	"application/epub+zip",
	"application/x-ipynb+json",
	"application/zip",
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"audio/mpeg",
	"audio/wav",
	"audio/ogg",
]);

const CONVERTIBLE_EXTENSIONS = new Set([
	".pdf",
	".doc",
	".docx",
	".ppt",
	".pptx",
	".xls",
	".xlsx",
	".rtf",
	".epub",
	".ipynb",
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".mp3",
	".wav",
	".ogg",
]);

const IMAGE_MIME_BY_EXTENSION = new Map<string, string>([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
	[".svg", "image/svg+xml"],
]);
const SUPPORTED_INLINE_IMAGE_MIME_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"image/svg+xml",
]);
const MAX_INLINE_IMAGE_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_INLINE_IMAGE_OUTPUT_BYTES = 300 * 1024;

// =============================================================================
// Utilities
// =============================================================================

/**
 * Build llms.txt candidates scoped to the requested URL
 */
function buildLlmEndpointCandidates(url: string): string[] {
	try {
		const parsed = new URL(url);
		if (parsed.pathname === "/") {
			return [`${parsed.origin}/.well-known/llms.txt`, `${parsed.origin}/llms.txt`, `${parsed.origin}/llms.md`];
		}

		const trimmedPath = parsed.pathname.replace(/\/+$/, "");
		const segments = trimmedPath.split("/").filter(Boolean);
		const scopeDepth = parsed.pathname.endsWith("/") ? segments.length : Math.max(segments.length - 1, 1);
		const endpoints: string[] = [];

		for (let depth = scopeDepth; depth >= 1; depth--) {
			const scope = `/${segments.slice(0, depth).join("/")}/`;
			endpoints.push(`${parsed.origin}${scope}llms.txt`, `${parsed.origin}${scope}llms.md`);
		}

		return endpoints;
	} catch {
		return [];
	}
}

/**
 * Normalize URL (add scheme if missing)
 */
function normalizeUrl(url: string): string {
	if (!url.match(/^https?:\/\//i)) {
		return `https://${url}`;
	}
	return url;
}

export function isReadableUrlPath(value: string): boolean {
	return /^https?:\/\//i.test(value) || /^www\./i.test(value);
}

// URL line selectors mirror the single/multi file forms: `:50`, `:50-100`, `:50+150`,
// comma-separated ranges, `:raw`, and compound `:range:raw` / `:raw:range`.
// A colon inside the URL authority is always a port (or userinfo separator), never a
// selector: `https://example.com:8080` and `www.example.com:8080` fetch that host:port
// with no line selector. To select a line on a bare host URL, add a trailing slash
// before the selector (e.g. `https://example.com/:80` reads line 80 of `https://example.com/`).
const URL_LINE_RANGE_RE = /^(\d+)(?:([-+])(\d+))?$/;

export interface ParsedReadUrlTarget {
	path: string;
	raw: boolean;
	offset?: number;
	limit?: number;
	ranges?: UrlLineRange[];
}

export interface UrlLineRange {
	startLine: number;
	endLine: number | undefined;
}

function isUrlLineRangeSelector(selector: string): boolean {
	if (selector.length === 0) return false;
	return selector.split(",").every(chunk => URL_LINE_RANGE_RE.test(chunk));
}

function parseUrlLineRangeChunk(chunk: string): UrlLineRange | null {
	const lineMatch = URL_LINE_RANGE_RE.exec(chunk);
	if (!lineMatch) return null;
	const startLine = Number.parseInt(lineMatch[1]!, 10);
	if (startLine < 1) {
		throw new ToolError("URL line selector 0 is invalid; lines are 1-indexed. Use :1.");
	}
	const sep = lineMatch[2];
	const rhs = lineMatch[3] ? Number.parseInt(lineMatch[3], 10) : undefined;
	let endLine: number | undefined;
	if (sep === "+") {
		if (rhs === undefined || rhs < 1) {
			throw new ToolError(`Invalid range ${startLine}+${rhs ?? 0}: count must be >= 1.`);
		}
		endLine = startLine + rhs - 1;
	} else if (sep === "-") {
		if (rhs === undefined || rhs < startLine) {
			throw new ToolError(`Invalid range ${startLine}-${rhs ?? 0}: end must be >= start.`);
		}
		endLine = rhs;
	}
	return { startLine, endLine };
}

function parseUrlLineRanges(selector: string): UrlLineRange[] | null {
	const parsed: UrlLineRange[] = [];
	for (const chunk of selector.split(",")) {
		const range = parseUrlLineRangeChunk(chunk);
		if (!range) return null;
		parsed.push(range);
	}
	if (parsed.length === 0) return null;
	parsed.sort((a, b) => a.startLine - b.startLine);
	const merged: UrlLineRange[] = [parsed[0]!];
	for (let index = 1; index < parsed.length; index++) {
		const current = parsed[index]!;
		const last = merged[merged.length - 1]!;
		if (last.endLine === undefined) continue;
		if (current.startLine <= last.endLine + 1) {
			if (current.endLine === undefined || current.endLine > last.endLine) {
				merged[merged.length - 1] = { startLine: last.startLine, endLine: current.endLine };
			}
			continue;
		}
		merged.push(current);
	}
	return merged;
}

export function parseReadUrlTarget(readPath: string): ParsedReadUrlTarget | null {
	const embedded = tryExtractEmbeddedUrlSelector(readPath);
	const urlPath = embedded?.path ?? readPath;
	if (!isReadableUrlPath(urlPath)) {
		return null;
	}

	const selector = embedded?.sel;
	let raw = selector === "raw";
	let rangeSelector = selector !== undefined && selector !== "raw" && !selector.includes(":") ? selector : undefined;
	if (selector?.includes(":")) {
		const [first, second, ...rest] = selector.split(":");
		rangeSelector = undefined;
		if (rest.length === 0 && first && second) {
			if (first === "raw" && isUrlLineRangeSelector(second)) {
				raw = true;
				rangeSelector = second;
			} else if (second === "raw" && isUrlLineRangeSelector(first)) {
				raw = true;
				rangeSelector = first;
			}
		}
	}
	if (rangeSelector) {
		const ranges = parseUrlLineRanges(rangeSelector);
		if (ranges) {
			if (ranges.length === 1) {
				const only = ranges[0]!;
				return {
					path: urlPath,
					raw,
					offset: only.startLine,
					limit: only.endLine !== undefined ? only.endLine - only.startLine + 1 : undefined,
				};
			}
			return { path: urlPath, raw, ranges };
		}
	}

	return { path: urlPath, raw };
}

function isParsableReadableUrl(value: string): boolean {
	try {
		new URL(normalizeUrl(value));
		return true;
	} catch {
		return false;
	}
}

function urlAuthorityEndIndex(readPath: string): number | null {
	const schemeMatch = /^https?:\/\//i.exec(readPath);
	let authorityStart: number;
	if (schemeMatch) {
		authorityStart = schemeMatch[0].length;
	} else if (/^www\./i.test(readPath)) {
		authorityStart = 0;
	} else {
		return null;
	}

	// HTTP(S) URL parsing (including scheme-less www. targets, normalized to https)
	// treats a backslash as a path separator too.
	for (let index = authorityStart; index < readPath.length; index++) {
		const char = readPath[index];
		if (char === "/" || char === "\\" || char === "?" || char === "#") {
			return index;
		}
	}
	return readPath.length;
}

function urlSelectorChunkKind(chunk: string): "raw" | "range" | null {
	if (chunk === "raw") return "raw";
	if (isUrlLineRangeSelector(chunk)) return "range";
	return null;
}

function isBareNumericLineSelector(selector: string): boolean {
	return /^\d+$/.test(selector);
}

/** Only colons inside the URL pathname are eligible for literal `:<digits>:raw` preservation. */
function isInUrlPathname(readPath: string, colonIndex: number): boolean {
	const authorityEnd = urlAuthorityEndIndex(readPath);
	if (authorityEnd === null || colonIndex <= authorityEnd) return false;
	const pathnameEnd = readPath.slice(authorityEnd).search(/[?#]/);
	return pathnameEnd === -1 || colonIndex < authorityEnd + pathnameEnd;
}

function isAfterUrlQueryOrFragment(readPath: string, colonIndex: number): boolean {
	const authorityEnd = urlAuthorityEndIndex(readPath);
	if (authorityEnd === null) return false;
	const queryIndex = readPath.indexOf("?", authorityEnd);
	const fragmentIndex = readPath.indexOf("#", authorityEnd);
	const boundary =
		queryIndex === -1 ? fragmentIndex : fragmentIndex === -1 ? queryIndex : Math.min(queryIndex, fragmentIndex);
	return boundary !== -1 && colonIndex > boundary;
}

function tryExtractEmbeddedUrlSelector(readPath: string): { path: string; sel?: string } | null {
	const lastColonIndex = readPath.lastIndexOf(":");
	if (lastColonIndex <= 0) {
		return null;
	}

	// Colons in userinfo (`user:pass@host`) and host:port (`host:8080`, `[::1]:8080`)
	// belong to the authority. Treating them as selectors drops the port from the fetch URL.
	const authorityEnd = urlAuthorityEndIndex(readPath);
	if (authorityEnd === null) {
		return null;
	}
	if (lastColonIndex < authorityEnd) {
		// With no path/query/fragment delimiter, a trailing selector can still follow a
		// complete authority (`host:raw`, `host:8080:10-20`). A valid URL means the final
		// colon is an actual numeric port, not a selector.
		if (authorityEnd < readPath.length || isParsableReadableUrl(readPath)) {
			return null;
		}
	}

	const candidateSelector = readPath.slice(lastColonIndex + 1);
	const candidateKind = urlSelectorChunkKind(candidateSelector);
	if (candidateKind === null) {
		return null;
	}
	let basePath = readPath.slice(0, lastColonIndex);
	if (!isReadableUrlPath(basePath)) {
		return null;
	}
	let selector = candidateSelector;
	const baseValid = isParsableReadableUrl(basePath);
	const innerColonIndex = basePath.lastIndexOf(":");
	if (innerColonIndex > 0) {
		const innerSelector = basePath.slice(innerColonIndex + 1);
		const innerKind = urlSelectorChunkKind(innerSelector);
		const preserveRawPathColon =
			baseValid &&
			candidateKind === "raw" &&
			isBareNumericLineSelector(innerSelector) &&
			isInUrlPathname(readPath, innerColonIndex);
		if (innerKind !== null && innerKind !== candidateKind && !preserveRawPathColon) {
			const peeledBase = basePath.slice(0, innerColonIndex);
			const inQueryOrFragment = isAfterUrlQueryOrFragment(readPath, innerColonIndex);
			if (
				(!baseValid || isInUrlPathname(readPath, innerColonIndex) || inQueryOrFragment) &&
				isReadableUrlPath(peeledBase) &&
				isParsableReadableUrl(peeledBase)
			) {
				basePath = peeledBase;
				selector = `${innerSelector}:${candidateSelector}`;
			}
		}
	}
	if (!isParsableReadableUrl(basePath)) {
		return null;
	}
	return { path: basePath, sel: selector };
}

/**
 * Normalize MIME type (lowercase, strip charset/params)
 */
function normalizeMime(contentType: string): string {
	return contentType.split(";")[0].trim().toLowerCase();
}

// Bound both parsing work and decoded filename size to a single modest header.
function getDispositionFilename(header: string): string | undefined {
	if (header.length > 8192 || /[\x00-\x1f\x7f]/.test(header.replaceAll("\t", ""))) return undefined;
	const separator = header.indexOf(";");
	if (separator < 0) return undefined;
	const parameter = /;[ \t]*([!#$%&'*+.^_`|~\w-]+)[ \t]*=[ \t]*(?:"((?:[^"\\]|\\.)*)"|([!#$%&'*+.^_`|~\w-]+))[ \t]*/y;
	let offset = separator;
	let plain: string | undefined;
	let extended: string | undefined;
	const seen = new Set<string>();
	while (offset < header.length) {
		parameter.lastIndex = offset;
		const match = parameter.exec(header);
		if (!match) return undefined;
		offset = parameter.lastIndex;
		const name = match[1].toLowerCase();
		if (name !== "filename" && name !== "filename*") continue;
		// Duplicate filename parameters are ambiguous, not an ordering override.
		if (seen.has(name)) return undefined;
		seen.add(name);
		const value = match[2] === undefined ? match[3] : match[2].replace(/\\(.)/g, "$1");
		if (name === "filename") {
			if (value) plain = value;
			continue;
		}
		// RFC 8187 ext-value: only UTF-8 is supported; quoted ext-values are invalid.
		const encoded =
			match[2] === undefined ? /^UTF-8'[A-Za-z0-9-]*'((?:[!#$&+.^_`|~\w-]|%[\da-fA-F]{2})*)$/i.exec(value) : null;
		if (!encoded) continue;
		try {
			const decoded = decodeURIComponent(encoded[1]);
			if (decoded && !/[\x00-\x1f\x7f]/.test(decoded)) extended = decoded;
		} catch {
			// Invalid UTF-8 or percent encoding must not escape classification.
		}
	}
	return extended ?? plain;
}

/**
 * Get extension from URL or Content-Disposition
 */
function getExtensionHint(url: string, contentDisposition?: string): string {
	if (contentDisposition) {
		const filename = getDispositionFilename(contentDisposition);
		if (filename !== undefined) return path.extname(filename).toLowerCase();
	}

	// Fall back to URL path
	try {
		const pathname = new URL(url).pathname;
		const ext = path.extname(pathname).toLowerCase();
		if (ext) return ext;
	} catch {}

	return "";
}

function isGenericMimeType(mime: string): boolean {
	return (
		mime.length === 0 || mime === "application/octet-stream" || mime === "binary/octet-stream" || mime === "unknown"
	);
}

/**
 * Check if content type is convertible via markit.
 */
function isConvertible(mime: string, extensionHint: string): boolean {
	return (
		CONVERTIBLE_MIMES.has(mime) ||
		(CONVERTIBLE_EXTENSIONS.has(extensionHint) && (extensionHint !== ".pdf" || isGenericMimeType(mime)))
	);
}

function resolveImageMimeType(mime: string, extensionHint: string): string | null {
	if (mime.startsWith("image/")) return mime;
	if (!isGenericMimeType(mime)) return null;
	return IMAGE_MIME_BY_EXTENSION.get(extensionHint) ?? null;
}

function isInlineImageMimeTypeSupported(mimeType: string): boolean {
	return SUPPORTED_INLINE_IMAGE_MIME_TYPES.has(mimeType);
}

/**
 * Try fetching URL with .md appended (llms.txt convention)
 */
async function tryMdSuffix(url: string, timeout: number, signal?: AbortSignal): Promise<string | null> {
	const candidates: string[] = [];

	try {
		const parsed = new URL(url);
		const pathname = parsed.pathname;

		if (pathname.endsWith("/")) {
			// /foo/bar/ -> /foo/bar/index.html.md
			candidates.push(`${parsed.origin}${pathname}index.html.md`);
		} else if (pathname.includes(".")) {
			// /foo/bar.html -> /foo/bar.html.md
			candidates.push(`${parsed.origin}${pathname}.md`);
		} else {
			// /foo/bar -> /foo/bar.md
			candidates.push(`${parsed.origin}${pathname}.md`);
		}
	} catch {
		return null;
	}

	if (signal?.aborted) {
		return null;
	}

	for (const candidate of candidates) {
		if (signal?.aborted) {
			return null;
		}
		const result = await loadPage(candidate, { timeout, signal });
		if (result.ok && result.content.trim().length > 100 && !looksLikeHtml(result.content)) {
			return result.content;
		}
	}

	return null;
}

/**
 * Try to fetch LLM-friendly endpoints
 */
async function tryLlmEndpoints(
	url: string,
	timeout: number,
	signal?: AbortSignal,
): Promise<{ content: string; endpoint: string } | null> {
	const endpoints = buildLlmEndpointCandidates(url);

	if (signal?.aborted || endpoints.length === 0) {
		return null;
	}

	for (const endpoint of endpoints) {
		if (signal?.aborted) {
			return null;
		}
		const result = await loadPage(endpoint, { timeout: Math.min(timeout, 5), signal });
		if (result.ok && result.content.trim().length > 100 && !looksLikeHtml(result.content)) {
			return { content: result.content, endpoint };
		}
	}
	return null;
}

/**
 * Try content negotiation for markdown/plain
 */
async function tryContentNegotiation(
	url: string,
	timeout: number,
	signal?: AbortSignal,
): Promise<{ content: string; type: string } | null> {
	if (signal?.aborted) {
		return null;
	}

	const result = await loadPage(url, {
		timeout,
		headers: { Accept: "text/markdown, text/plain;q=0.9, text/html;q=0.8" },
		signal,
	});

	if (!result.ok) return null;

	const mime = normalizeMime(result.contentType);
	if ((mime.includes("markdown") || mime === "text/plain") && !looksLikeHtml(result.content)) {
		return { content: result.content, type: result.contentType };
	}

	return null;
}

/**
 * Read a single HTML attribute from a tag string
 */
function getHtmlAttribute(tag: string, attribute: string): string | null {
	const pattern = new RegExp(`\\b${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, "i");
	const match = tag.match(pattern);
	if (!match) return null;
	return (match[1] ?? match[2] ?? match[3] ?? "").trim();
}

/**
 * Extract bounded <head> markup to avoid expensive whole-page parsing
 */
function extractHeadHtml(html: string): string {
	const lower = html.toLowerCase();
	const headStart = lower.indexOf("<head");
	if (headStart === -1) {
		return html.slice(0, 32 * 1024);
	}

	const headTagEnd = html.indexOf(">", headStart);
	if (headTagEnd === -1) {
		return html.slice(headStart, headStart + 32 * 1024);
	}

	const headEnd = lower.indexOf("</head>", headTagEnd + 1);
	const fallbackEnd = Math.min(html.length, headTagEnd + 1 + 32 * 1024);
	return html.slice(headStart, headEnd === -1 ? fallbackEnd : headEnd + 7);
}

/**
 * Parse alternate links from HTML head
 */
function parseAlternateLinks(html: string, pageUrl: string): string[] {
	const links: string[] = [];

	try {
		const pagePath = new URL(pageUrl).pathname;
		const headHtml = extractHeadHtml(html);
		const linkTags = headHtml.match(/<link\b[^>]*>/gi) ?? [];

		for (const tag of linkTags) {
			const rel = getHtmlAttribute(tag, "rel")?.toLowerCase() ?? "";
			const relTokens = rel.split(/\s+/).filter(Boolean);
			if (!relTokens.includes("alternate")) continue;

			const href = getHtmlAttribute(tag, "href");
			const type = getHtmlAttribute(tag, "type")?.toLowerCase() ?? "";
			if (!href) continue;

			// Skip site-wide feeds
			if (
				href.includes("RecentChanges") ||
				href.includes("Special:") ||
				href.includes("/feed/") ||
				href.includes("action=feed")
			) {
				continue;
			}

			if (type.includes("markdown")) {
				links.push(href);
			} else if (
				(type.includes("rss") || type.includes("atom") || type.includes("feed")) &&
				(href.includes(pagePath) || href.includes("comments"))
			) {
				links.push(href);
			}
		}
	} catch {}

	return links;
}

/**
 * Extract document links from HTML (for PDF/DOCX wrapper pages)
 */
function extractDocumentLinks(html: string, baseUrl: string): string[] {
	const links: string[] = [];
	const seen = new Set<string>();

	try {
		const anchorTags = html.slice(0, 512 * 1024).match(/<a\b[^>]*>/gi) ?? [];
		for (const tag of anchorTags) {
			const href = getHtmlAttribute(tag, "href");
			if (!href) continue;

			const ext = path.extname(href).toLowerCase();
			if (!CONVERTIBLE_EXTENSIONS.has(ext)) continue;

			const resolved = href.startsWith("http") ? href : new URL(href, baseUrl).href;
			if (seen.has(resolved)) continue;
			seen.add(resolved);
			links.push(resolved);
			if (links.length >= 20) break;
		}
	} catch {}

	return links;
}

/**
 * Strip CDATA wrapper and clean text
 */
function cleanFeedText(text: string): string {
	return text
		.replace(/<!\[CDATA\[/g, "")
		.replace(/\]\]>/g, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&")
		.replace(/&quot;/g, '"')
		.replace(/<[^>]+>/g, "") // Strip HTML tags
		.trim();
}

/**
 * Parse RSS/Atom feed to markdown
 */
async function parseFeedToMarkdown(content: string, maxItems = 10): Promise<string> {
	try {
		const doc = (await parseHtmlLazy(content)).document;

		// Try RSS
		const channel = doc.querySelector("channel");
		if (channel) {
			const title = cleanFeedText(channel.querySelector("title")?.text || "RSS Feed");
			const items = channel.querySelectorAll("item").slice(0, maxItems);

			let md = `# ${title}\n\n`;
			for (const item of items) {
				const itemTitle = cleanFeedText(item.querySelector("title")?.text || "Untitled");
				const link = cleanFeedText(item.querySelector("link")?.text || "");
				const pubDate = cleanFeedText(item.querySelector("pubDate")?.text || "");
				const desc = cleanFeedText(item.querySelector("description")?.text || "");

				md += `## ${itemTitle}\n`;
				if (pubDate) md += `*${pubDate}*\n\n`;
				if (desc) md += `${desc.slice(0, 500)}${desc.length > 500 ? "..." : ""}\n\n`;
				if (link) md += `[Read more](${link})\n\n`;
				md += "---\n\n";
			}
			return md;
		}

		// Try Atom
		const feed = doc.querySelector("feed");
		if (feed) {
			const title = cleanFeedText(feed.querySelector("title")?.text || "Atom Feed");
			const entries = feed.querySelectorAll("entry").slice(0, maxItems);

			let md = `# ${title}\n\n`;
			for (const entry of entries) {
				const entryTitle = cleanFeedText(entry.querySelector("title")?.text || "Untitled");
				const link = entry.querySelector("link")?.getAttribute("href") || "";
				const updated = cleanFeedText(entry.querySelector("updated")?.text || "");
				const summary = cleanFeedText(
					entry.querySelector("summary")?.text || entry.querySelector("content")?.text || "",
				);

				md += `## ${entryTitle}\n`;
				if (updated) md += `*${updated}*\n\n`;
				if (summary) md += `${summary.slice(0, 500)}${summary.length > 500 ? "..." : ""}\n\n`;
				if (link) md += `[Read more](${link})\n\n`;
				md += "---\n\n";
			}
			return md;
		}
	} catch {}

	return content; // Fall back to raw content
}

export async function renderHtmlToText(
	html: string,
	signal?: AbortSignal,
): Promise<{ content: string; ok: boolean; method: string }> {
	try {
		signal?.throwIfAborted();
		const content = await nativeHtml().htmlToMarkdown(html, { cleanContent: true });
		if (content.trim().length > 100 && !isLowQualityOutput(content)) {
			return { content, ok: true, method: "native" };
		}
	} catch {
		// Native conversion failed; the caller returns its bounded raw HTML.
		signal?.throwIfAborted();
	}
	return { content: "", ok: false, method: "none" };
}

/**
 * Check if lynx output looks JS-gated or mostly navigation
 */
function isLowQualityOutput(content: string): boolean {
	const lower = content.toLowerCase();

	// JS-gated indicators
	const jsGated = [
		"enable javascript",
		"javascript required",
		"turn on javascript",
		"please enable javascript",
		"browser not supported",
	];
	if (content.length < 1024 && jsGated.some(t => lower.includes(t))) {
		return true;
	}

	// Mostly navigation (high link/menu density)
	const lines = content.split("\n").filter(l => l.trim());
	const shortLines = lines.filter(l => l.trim().length < 40);
	if (lines.length > 10 && shortLines.length / lines.length > 0.7) {
		return true;
	}

	return false;
}

/**
 * Format JSON
 */
function formatJson(content: string): string {
	try {
		return JSON.stringify(JSON.parse(content), null, 2);
	} catch {
		return content;
	}
}

interface FetchImagePayload {
	data: string;
	mimeType: string;
}

type FetchRenderResult = RenderResult & {
	image?: FetchImagePayload;
};

// =============================================================================
// Unified Special Handler Dispatch
// =============================================================================

/**
 * Try all special handlers
 */
async function handleSpecialUrls(
	url: string,
	timeout: number,
	signal: AbortSignal | undefined,
	storage: AgentStorage | null,
	settings: Settings,
): Promise<FetchRenderResult | null> {
	for (const handler of getSpecialHandlers()) {
		if (signal?.aborted) {
			throw new ToolAbortError();
		}
		const result = await handler(url, timeout, signal, storage, settings);
		if (result) return result;
	}
	return null;
}

/** Test-only seam for verifying lazy special-handler loading and dispatch. */
export const fetchSpecialHandlerTestHooks = {
	dispatch: handleSpecialUrls,
};

// =============================================================================
// Main Render Function
// =============================================================================

export async function tryInsaneFallback(args: {
	url: string;
	finalUrl: string;
	timeout: number;
	raw: boolean;
	settings: Settings;
	signal: AbortSignal | undefined;
	fetchedAt: string;
	notes: string[];
}): Promise<FetchRenderResult | null> {
	if (args.raw) return null;
	if (args.settings.get("web.insaneFallback") !== true) return null;
	args.notes.push(INSANE_NOTES.securityDisabled);
	return null;
}

/**
 * Main render function implementing the full pipeline
 */
async function renderUrl(
	url: string,
	timeout: number,
	raw: boolean,
	settings: Settings,
	signal: AbortSignal | undefined,
	storage: AgentStorage | null,
): Promise<FetchRenderResult> {
	const notes: string[] = [];
	const fetchedAt = new Date().toISOString();
	if (signal?.aborted) {
		throw new ToolAbortError();
	}
	const preflightSignal = ptree.combineSignals(signal, timeout * 1000);

	// Handle internal protocol URLs (e.g., pi-internal://) - return empty
	if (url.startsWith("pi-internal://")) {
		return {
			url,
			finalUrl: url,
			contentType: "text/plain",
			method: "internal",
			content: "",
			fetchedAt,
			truncated: false,
			notes: ["Internal protocol URL - no external content"],
		};
	}

	// Step 0: Normalize URL (ensure scheme for special handlers)
	url = normalizeUrl(url);
	const publicUrl = await validatePublicHttpUrl(url, { signal: preflightSignal });
	if (signal?.aborted) throw new ToolAbortError();
	if (!publicUrl.ok) {
		notes.push(`Blocked URL fetch: target URL is not public HTTP(S): ${publicUrl.reason}`);
		return {
			url,
			finalUrl: url,
			contentType: "unknown",
			method: "failed",
			content: "",
			fetchedAt,
			truncated: false,
			notes,
		};
	}
	url = publicUrl.url.toString();

	// Step 1: Try special handlers for known sites (unless raw mode)
	if (!raw) {
		const specialResult = await handleSpecialUrls(url, timeout, signal, storage, settings);
		if (specialResult) return specialResult;
	}

	// Step 2: Fetch page
	const response = await loadPage(url, { timeout, signal });
	if (signal?.aborted) {
		throw new ToolAbortError();
	}
	if (!response.ok) {
		const failureNote =
			response.error ?? (response.status ? `Failed to fetch URL (HTTP ${response.status})` : "Failed to fetch URL");
		notes.push(failureNote);
		const insane = await tryInsaneFallback({
			url,
			finalUrl: response.finalUrl || url,
			timeout,
			raw,
			settings,
			signal,
			fetchedAt,
			notes,
		});
		if (insane) return insane;
		return {
			url,
			finalUrl: response.finalUrl || url,
			contentType: response.contentType || "unknown",
			method: "failed",
			content: "",
			fetchedAt,
			truncated: false,
			notes,
		};
	}

	const { finalUrl, content: rawContent } = response;
	const mime = normalizeMime(response.contentType);
	const extHint = getExtensionHint(finalUrl);
	let isPdf =
		mime === "application/pdf" || mime === "application/x-pdf" || (extHint === ".pdf" && isGenericMimeType(mime));

	// Raw PDF inspection is explicit; never substitute PDF bytes for failed text extraction.
	if (raw && isPdf) {
		const output = finalizeOutput(rawContent);
		return {
			url,
			finalUrl,
			contentType: mime,
			method: "raw",
			content: output.content,
			fetchedAt,
			truncated: output.truncated,
			notes,
		};
	}

	// Classify generic downloads from the bounded binary response before dispatch.
	// Both image rendering and document conversion reuse these bytes.
	const dispositionBinary =
		!raw && isGenericMimeType(mime)
			? response.buffer
				? { ok: true as const, buffer: response.buffer, contentDisposition: response.contentDisposition }
				: await fetchBinary(finalUrl, timeout, signal)
			: undefined;
	if (dispositionBinary && !dispositionBinary.ok) {
		notes.push(dispositionBinary.error ? `Binary fetch failed: ${dispositionBinary.error}` : "Binary fetch failed");
		return {
			url,
			finalUrl,
			contentType: mime,
			method: "failed",
			content: "",
			fetchedAt,
			truncated: false,
			notes,
		};
	}
	const effectiveExt = dispositionBinary?.ok
		? getExtensionHint(finalUrl, dispositionBinary.contentDisposition)
		: extHint;
	isPdf =
		mime === "application/pdf" ||
		mime === "application/x-pdf" ||
		(effectiveExt === ".pdf" && isGenericMimeType(mime));
	const imageMimeType = isPdf ? undefined : resolveImageMimeType(mime, effectiveExt);
	let skipConvertibleBinaryRetry = false;
	if (imageMimeType) {
		if (!isInlineImageMimeTypeSupported(imageMimeType)) {
			notes.push(
				`Image MIME type ${imageMimeType} is unsupported for inline model serialization; returning text metadata only`,
			);
			const shouldTryConvertibleFallback = isConvertible(mime, effectiveExt);
			if (shouldTryConvertibleFallback) {
				notes.push("Attempting binary conversion fallback for unsupported image MIME type");
			} else {
				notes.push("Falling back to textual rendering from initial response");
			}
			skipConvertibleBinaryRetry = !shouldTryConvertibleFallback;
		} else {
			const binary = dispositionBinary ?? (await fetchBinary(finalUrl, timeout, signal));
			if (binary.ok) {
				notes.push("Fetched image binary");
				let convertedText: string | null = null;
				if (imageMimeType !== "image/svg+xml") {
					const conversionExtension = getExtensionHint(finalUrl, binary.contentDisposition) || extHint;
					const converted = await convertWithMarkit(binary.buffer, conversionExtension, timeout, signal);
					if (converted.ok) {
						// See the non-empty conversion note near the document path
						// below (#5433): short conversions still beat raw fallback.
						if (converted.content.trim().length > 0) {
							notes.push("Converted with markit");
							convertedText = converted.content;
						} else {
							notes.push("markit conversion produced no usable output");
						}
					} else if (converted.error) {
						notes.push(`markit conversion failed: ${converted.error}`);
					} else {
						notes.push("markit conversion failed");
					}
				}

				if (binary.buffer.byteLength > MAX_INLINE_IMAGE_SOURCE_BYTES) {
					notes.push(
						`Image exceeds inline source limit (${binary.buffer.byteLength} bytes > ${MAX_INLINE_IMAGE_SOURCE_BYTES} bytes)`,
					);
					const output = finalizeOutput(
						convertedText ?? `Fetched image content (${imageMimeType}), but it is too large to inline render.`,
					);
					return {
						url,
						finalUrl,
						contentType: imageMimeType,
						method: convertedText ? "markit" : "image-too-large",
						content: output.content,
						fetchedAt,
						truncated: output.truncated,
						notes,
					};
				}
				let imageBytes: Uint8Array | undefined = binary.buffer;
				if (imageMimeType === "image/svg+xml") {
					try {
						imageBytes = await rasterizeSvgInputBytes(binary.buffer);
					} catch (error) {
						notes.push(`SVG rasterization failed: ${error instanceof Error ? error.message : String(error)}`);
						imageBytes = undefined;
					}
				}

				const resized = imageBytes
					? await resizeImage(
							{
								type: "image",
								data: Buffer.from(imageBytes).toBase64(),
								mimeType: imageMimeType === "image/svg+xml" ? "image/png" : imageMimeType,
							},
							{ maxBytes: MAX_INLINE_IMAGE_OUTPUT_BYTES },
						)
					: undefined;
				const isDecodedImage =
					resized !== undefined &&
					resized.originalWidth > 0 &&
					resized.originalHeight > 0 &&
					resized.width > 0 &&
					resized.height > 0;
				if (!isDecodedImage || resized === undefined) {
					notes.push(`Fetched payload could not be decoded as ${imageMimeType}; returning text metadata only`);
					const output = finalizeOutput(
						convertedText ??
							rawContent ??
							`Fetched payload was labeled ${imageMimeType}, but bytes were not a valid image.`,
					);
					return {
						url,
						finalUrl,
						contentType: imageMimeType,
						method: convertedText ? "markit" : "image-invalid",
						content: output.content,
						fetchedAt,
						truncated: output.truncated,
						notes,
					};
				}
				if (resized.buffer.length > MAX_INLINE_IMAGE_OUTPUT_BYTES) {
					notes.push(
						`Image exceeds inline output limit after resize (${resized.buffer.length} bytes > ${MAX_INLINE_IMAGE_OUTPUT_BYTES} bytes)`,
					);
					const output = finalizeOutput(
						convertedText ?? `Fetched image content (${imageMimeType}), but it is too large to inline render.`,
					);
					return {
						url,
						finalUrl,
						contentType: imageMimeType,
						method: convertedText ? "markit" : "image-too-large",
						content: output.content,
						fetchedAt,
						truncated: output.truncated,
						notes,
					};
				}

				const dimensionNote = formatDimensionNote(resized);
				let imageSummary = convertedText ?? `Fetched image content (${resized.mimeType}).`;
				if (dimensionNote) {
					imageSummary += `\n${dimensionNote}`;
				}
				const output = finalizeOutput(imageSummary);
				return {
					url,
					finalUrl,
					contentType: resized.mimeType,
					method: "image",
					content: output.content,
					fetchedAt,
					truncated: output.truncated,
					notes,
					image: {
						data: resized.data,
						mimeType: resized.mimeType,
					},
				};
			}
			notes.push(binary.error ? `Binary fetch failed: ${binary.error}` : "Binary fetch failed");
			notes.push("Falling back to textual rendering from initial response");
			skipConvertibleBinaryRetry = true;
		}
	}

	// Step 3: Handle convertible binary files (PDF, DOCX, etc.)
	if (!skipConvertibleBinaryRetry && (isPdf || isConvertible(mime, effectiveExt))) {
		const binary = dispositionBinary ?? (await fetchBinary(finalUrl, timeout, signal));
		if (binary.ok) {
			const ext = isPdf ? ".pdf" : getExtensionHint(finalUrl, binary.contentDisposition) || extHint;
			const converted = await convertWithMarkit(binary.buffer, ext, timeout, signal);
			if (converted.ok) {
				// A non-empty conversion is preferable to raw bytes: short PDFs are still readable text.
				if (converted.content.trim().length > 0) {
					notes.push(isPdf ? "Extracted PDF with native inspector" : "Converted with markit");
					const output = finalizeOutput(converted.content);
					return {
						url,
						finalUrl,
						contentType: mime,
						method: isPdf ? "pdf" : "markit",
						content: output.content,
						fetchedAt,
						truncated: output.truncated,
						notes,
					};
				}
				notes.push(
					isPdf ? "PDF conversion produced no usable output" : "markit conversion produced no usable output",
				);
			} else if (converted.error) {
				notes.push(`${isPdf ? "PDF conversion" : "markit conversion"} failed: ${converted.error}`);
			} else {
				notes.push(isPdf ? "PDF conversion failed" : "markit conversion failed");
			}
		} else if (binary.error) {
			notes.push(`Binary fetch failed: ${binary.error}`);
		} else {
			notes.push("Binary fetch failed");
		}
		if (isPdf) {
			return {
				url,
				finalUrl,
				contentType: mime,
				method: "failed",
				content: "",
				fetchedAt,
				truncated: false,
				notes,
			};
		}
	}

	// Step 4: Handle non-HTML text content
	const isHtml = mime.includes("html") || mime.includes("xhtml");
	const isJson = mime.includes("json");
	const isXml = mime.includes("xml") && !isHtml;
	const isText = mime.includes("text/plain") || mime.includes("text/markdown");
	const isFeed = mime.includes("rss") || mime.includes("atom") || mime.includes("feed");

	if (isJson) {
		const output = finalizeOutput(formatJson(rawContent));
		return {
			url,
			finalUrl,
			contentType: mime,
			method: "json",
			content: output.content,
			fetchedAt,
			truncated: output.truncated,
			notes,
		};
	}

	if (isFeed || (isXml && (rawContent.includes("<rss") || rawContent.includes("<feed")))) {
		const parsed = await parseFeedToMarkdown(rawContent);
		const output = finalizeOutput(parsed);
		return {
			url,
			finalUrl,
			contentType: mime,
			method: "feed",
			content: output.content,
			fetchedAt,
			truncated: output.truncated,
			notes,
		};
	}

	if (isText && !looksLikeHtml(rawContent)) {
		const output = finalizeOutput(rawContent);
		return {
			url,
			finalUrl,
			contentType: mime,
			method: "text",
			content: output.content,
			fetchedAt,
			truncated: output.truncated,
			notes,
		};
	}

	// Step 5: For HTML, try digestible formats first (unless raw mode)
	if (isHtml && !raw) {
		// 5A: Check for page-specific markdown alternate
		const alternates = parseAlternateLinks(rawContent, finalUrl);
		const markdownAlt = alternates.find(alt => alt.endsWith(".md") || alt.includes("markdown"));
		if (markdownAlt) {
			const resolved = markdownAlt.startsWith("http") ? markdownAlt : new URL(markdownAlt, finalUrl).href;
			const altResult = await loadPage(resolved, { timeout, signal });
			if (altResult.ok && altResult.content.trim().length > 100 && !looksLikeHtml(altResult.content)) {
				notes.push(`Used markdown alternate: ${resolved}`);
				const output = finalizeOutput(altResult.content);
				return {
					url,
					finalUrl,
					contentType: "text/markdown",
					method: "alternate-markdown",
					content: output.content,
					fetchedAt,
					truncated: output.truncated,
					notes,
				};
			}
		}

		// 5B: Try URL.md suffix (llms.txt convention)
		const mdSuffix = await tryMdSuffix(finalUrl, timeout, signal);
		if (mdSuffix) {
			notes.push("Found .md suffix version");
			const output = finalizeOutput(mdSuffix);
			return {
				url,
				finalUrl,
				contentType: "text/markdown",
				method: "md-suffix",
				content: output.content,
				fetchedAt,
				truncated: output.truncated,
				notes,
			};
		}

		// 5C: Content negotiation
		const negotiated = await tryContentNegotiation(url, timeout, signal);
		if (negotiated) {
			notes.push(`Content negotiation returned ${negotiated.type}`);
			const output = finalizeOutput(negotiated.content);
			return {
				url,
				finalUrl,
				contentType: normalizeMime(negotiated.type),
				method: "content-negotiation",
				content: output.content,
				fetchedAt,
				truncated: output.truncated,
				notes,
			};
		}

		// 5D: Check for feed alternates
		const feedAlternates = alternates.filter(alt => !alt.endsWith(".md") && !alt.includes("markdown"));
		for (const altUrl of feedAlternates.slice(0, 2)) {
			const resolved = altUrl.startsWith("http") ? altUrl : new URL(altUrl, finalUrl).href;
			const altResult = await loadPage(resolved, { timeout, signal });
			if (altResult.ok && altResult.content.trim().length > 200) {
				notes.push(`Used feed alternate: ${resolved}`);
				const parsed = await parseFeedToMarkdown(altResult.content);
				const output = finalizeOutput(parsed);
				return {
					url,
					finalUrl,
					contentType: "application/feed",
					method: "alternate-feed",
					content: output.content,
					fetchedAt,
					truncated: output.truncated,
					notes,
				};
			}
		}

		if (signal?.aborted) {
			throw new ToolAbortError();
		}

		// 5E: Render only the bytes already fetched above.
		const htmlResult = await renderHtmlToText(rawContent, signal);
		if (!htmlResult.ok) {
			notes.push("native HTML rendering failed");
			const insane = await tryInsaneFallback({ url, finalUrl, timeout, raw, settings, signal, fetchedAt, notes });
			if (insane) return insane;
			const output = finalizeOutput(rawContent);
			return {
				url,
				finalUrl,
				contentType: mime,
				method: "raw-html",
				content: output.content,
				fetchedAt,
				truncated: output.truncated,
				notes,
			};
		}

		// Step 6: If rendered output is low quality, try more targeted fallbacks
		if (isLowQualityOutput(htmlResult.content)) {
			const docLinks = extractDocumentLinks(rawContent, finalUrl);
			if (docLinks.length > 0) {
				const docUrl = docLinks[0];
				const binary = await fetchBinary(docUrl, timeout, signal);
				if (binary.ok) {
					const ext = getExtensionHint(docUrl, binary.contentDisposition);
					const converted = await convertWithMarkit(binary.buffer, ext, timeout, signal);
					if (converted.ok && converted.content.trim().length > (ext === ".pdf" ? 0 : htmlResult.content.length)) {
						notes.push(`Extracted and converted document: ${docUrl}`);
						const output = finalizeOutput(converted.content);
						return {
							url,
							finalUrl,
							contentType: "application/document",
							method: "extracted-document",
							content: output.content,
							fetchedAt,
							truncated: output.truncated,
							notes,
						};
					}
					if (!converted.ok && converted.error) {
						notes.push(`${ext === ".pdf" ? "PDF conversion" : "markit conversion"} failed: ${converted.error}`);
					} else if (converted.ok && !converted.content.trim()) {
						notes.push(
							ext === ".pdf"
								? "PDF conversion produced no usable output"
								: "markit conversion produced no usable output",
						);
					}
				} else if (binary.error) {
					notes.push(`Binary fetch failed: ${binary.error}`);
				}
			}

			const llmResult = await tryLlmEndpoints(finalUrl, timeout, signal);
			if (llmResult) {
				notes.push(`Used llms.txt fallback: ${llmResult.endpoint}`);
				const output = finalizeOutput(llmResult.content);
				return {
					url,
					finalUrl,
					contentType: "text/plain",
					method: "llms.txt",
					content: output.content,
					fetchedAt,
					truncated: output.truncated,
					notes,
				};
			}

			const insaneLowQuality = await tryInsaneFallback({
				url,
				finalUrl,
				timeout,
				raw,
				settings,
				signal,
				fetchedAt,
				notes,
			});
			if (insaneLowQuality) return insaneLowQuality;
			notes.push("Page appears to require JavaScript or is mostly navigation");
		}

		const output = finalizeOutput(htmlResult.content);
		return {
			url,
			finalUrl,
			contentType: mime,
			method: htmlResult.method,
			content: output.content,
			fetchedAt,
			truncated: output.truncated,
			notes,
		};
	}

	// Fallback: return raw content
	const output = finalizeOutput(rawContent);
	return {
		url,
		finalUrl,
		contentType: mime,
		method: "raw",
		content: output.content,
		fetchedAt,
		truncated: output.truncated,
		notes,
	};
}

// =============================================================================
// Tool Definition
// =============================================================================

export interface ReadUrlToolDetails {
	kind: "url";
	url: string;
	finalUrl: string;
	contentType: string;
	method: string;
	truncated: boolean;
	notes: string[];
	meta?: OutputMeta;
}

interface ReadUrlCacheEntry {
	artifactId?: string;
	artifactFailureDiagnostic?: string;
	details: ReadUrlToolDetails;
	image?: FetchImagePayload;
	/** Complete URL output, including its preamble and body. */
	output: string;
	/** UTF-16 code-unit offset of the preamble in `output`. */
	preambleChars: number;
	/** Offset of the preamble after `wrapUntrustedContent(output)` is persisted. */
	wrappedPreambleChars?: number;
}

// Entries hold whole-page outputs and image payloads, so this map must stay
// bounded in long-lived hosts (TUI, SDK broker). Each fetch caches one entry
// under up to two keys (requested + final URL). FIFO eviction is sufficient:
// a miss simply refetches, so correctness never depends on a hit.
export const READ_URL_CACHE_MAX_KEYS = 64;

// A transcript path alone cannot identify an adopted store. Keep the owner
// snapshot internal; callers receive only the page, never its authority token.
const readUrlCache = new Map<
	string,
	{
		entry: ReadUrlCacheEntry;
		artifactOwnerToken?: symbol;
		sessionId?: string | null;
		identityGeneration?: number;
	}
>();

function getReadUrlCacheKey(session: ToolSession, requestedUrl: string, raw: boolean): string {
	const sessionFile = session.getSessionFile();
	const sessionId = session.getSessionId?.();
	const scope = sessionFile ? `file:${sessionFile}` : sessionId ? `session:${sessionId}` : `cwd:${session.cwd}`;
	return `${scope}::${raw ? "raw" : "rendered"}::${normalizeUrl(requestedUrl)}`;
}

/** Test-only seam for deterministic module-global cache assertions. */
export const readUrlCacheTestHooks = {
	get size(): number {
		return readUrlCache.size;
	},
	get retainedOutputChars(): number {
		let total = 0;
		for (const { entry } of new Set(readUrlCache.values())) total += entry.output.length;
		return total;
	},
	reset(): void {
		readUrlCache.clear();
	},
};

async function readArtifactOutput(session: ToolSession, artifactId: string): Promise<string | null> {
	const artifactsDir = session.getArtifactsDir?.();
	if (!artifactsDir) return null;

	try {
		const files = await fs.readdir(artifactsDir);
		const match = files.find(file => file.startsWith(`${artifactId}.`));
		if (!match) return null;
		return await Bun.file(path.join(artifactsDir, match)).text();
	} catch {
		return null;
	}
}

async function materializeReadUrlCacheEntry(
	session: ToolSession,
	entry: ReadUrlCacheEntry,
): Promise<ReadUrlCacheEntry | null> {
	if (entry.output.length > 0) return entry;
	if (entry.artifactId) {
		const artifactOutput = await readArtifactOutput(session, entry.artifactId);
		if (artifactOutput !== null) {
			// Artifacts retain their trust-boundary wrapper. Keep the raw preamble
			// coordinate alongside the escaped coordinate for live/rehydrated parity.
			return {
				...entry,
				output: artifactOutput,
				...(entry.wrappedPreambleChars !== undefined ? { wrappedPreambleChars: entry.wrappedPreambleChars } : {}),
			};
		}
	}
	return null;
}

const ARTIFACT_NOFOLLOW = process.platform === "win32" ? 0 : (nodeFs.constants.O_NOFOLLOW ?? 0);

async function unlinkOwnedStaging(staging: string, dev: bigint, ino: bigint): Promise<void> {
	try {
		const stat = await fs.lstat(staging, { bigint: true });
		if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== dev || stat.ino !== ino) return;
		await fs.unlink(staging);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/**
 * Publish text at an explicit artifact path the way `ArtifactManager.save` does:
 * a temp file opened with `O_NOFOLLOW` and mode 0600, then rename. A symlink is
 * not followed. A pre-existing regular file is replaced, so mode 0644 is not kept.
 * When `assertOwner` is provided, every staging await is fenced and the final
 * rename is synchronous after the last owner check so publication cannot land
 * on a path retired by a concurrent session change.
 */
export async function publishExplicitArtifactText(
	destination: string,
	text: string,
	assertOwner?: () => void,
): Promise<void> {
	assertOwner?.();
	const bytes = Buffer.from(text, "utf8");
	const parent = path.dirname(destination);
	// Bun.write created a missing parent. Match that when the allocated path's
	// directory does not exist yet.
	try {
		await fs.lstat(parent);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		assertOwner?.();
		await fs.mkdir(parent, { recursive: true, mode: 0o700 });
	}
	assertOwner?.();
	// Keep the staging component a fixed length. A destination basename near NAME_MAX
	// plus a UUID would make the temp name longer than the filesystem allows.
	const staging = path.join(parent, `.artifact-${randomUUID()}.staging`);
	let handle: fs.FileHandle | undefined;
	let stagedDev: bigint | undefined;
	let stagedIno: bigint | undefined;
	let published = false;
	try {
		handle = await fs.open(
			staging,
			nodeFs.constants.O_CREAT | nodeFs.constants.O_EXCL | nodeFs.constants.O_WRONLY | ARTIFACT_NOFOLLOW,
			0o600,
		);
		const opened = await handle.stat({ bigint: true });
		stagedDev = opened.dev;
		stagedIno = opened.ino;
		assertOwner?.();
		if (process.platform !== "win32") await handle.chmod(0o600);
		assertOwner?.();
		await handle.writeFile(bytes);
		assertOwner?.();
		await handle.sync();
		assertOwner?.();
		const staged = await handle.stat({ bigint: true });
		assertOwner?.();
		if (process.platform !== "win32" && (Number(staged.mode) & 0o777) !== 0o600) {
			throw new Error("artifact_publish_mode");
		}
		await handle.close();
		handle = undefined;
		assertOwner?.();

		let existing: nodeFs.Stats | undefined;
		try {
			existing = await fs.lstat(destination);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (existing?.isSymbolicLink()) throw new Error("artifact_destination_symlink");
		if (existing && !existing.isFile()) throw new Error("artifact_destination_not_file");

		// Final owner check and publication share one synchronous turn. A fork
		// during staging or sync therefore cannot rename into the retired path.
		if (assertOwner) {
			assertOwner();
			nodeFs.renameSync(staging, destination);
		} else {
			await fs.rename(staging, destination);
		}
		const named = await fs.lstat(destination, { bigint: true });
		assertOwner?.();
		if (
			!named.isFile() ||
			named.isSymbolicLink() ||
			named.dev !== stagedDev ||
			named.ino !== stagedIno ||
			(process.platform !== "win32" && (Number(named.mode) & 0o777) !== 0o600)
		) {
			throw new Error("artifact_destination_identity_changed");
		}
		published = true;
	} finally {
		if (handle) await handle.close().catch(() => undefined);
		if (!published && stagedDev !== undefined && stagedIno !== undefined) {
			await unlinkOwnedStaging(staging, stagedDev, stagedIno);
		}
	}
}

function prepareReadUrlArtifactOutput(
	output: string,
	raw: boolean,
): { status: "ready"; text: string } | { status: "failed"; diagnostic: string } {
	if (raw) return { status: "ready", text: output };
	const fragmentMasked = maskActiveMultilineSecretFragments(output);
	const masked = maskActiveSecretsForArtifact(fragmentMasked);
	if (masked.status === "failed") return masked;
	if (masked.content !== output && Buffer.byteLength(masked.content, "utf-8") > DEFAULT_ARTIFACT_MAX_BYTES) {
		return {
			status: "failed",
			diagnostic: "artifact withheld because secret-masked output exceeds the artifact size limit",
		};
	}
	return { status: "ready", text: masked.content };
}

async function persistReadUrlArtifact(
	session: ToolSession,
	output: string,
	assertOwner: () => void,
	raw: boolean,
): Promise<{ artifactId?: string; failure?: string }> {
	const prepared = prepareReadUrlArtifactOutput(output, raw);
	if (prepared.status === "failed") return { failure: prepared.diagnostic };
	try {
		const outcome = await awaitBoundedArtifactOperation(async () => {
			assertOwner();
			const { path: artifactPath, id } = (await session.allocateOutputArtifact?.("read")) ?? {};
			assertOwner();
			if (!artifactPath) return undefined;
			await publishExplicitArtifactText(artifactPath, wrapUntrustedContent(prepared.text), assertOwner);
			assertOwner();
			return id;
		}, "publication");
		const failure = artifactSaveFailureText(outcome);
		if (failure) return { failure };
		if (outcome.status !== "settled" || !outcome.value) return {};
		return { artifactId: outcome.value };
	} catch {
		return { failure: "no artifact reference is available" };
	}
}

async function ensureReadUrlCacheArtifact(
	session: ToolSession,
	entry: ReadUrlCacheEntry,
	assertOwner: () => void,
	raw: boolean,
): Promise<ReadUrlCacheEntry> {
	if (entry.artifactId || entry.artifactFailureDiagnostic) return entry;
	const persisted = await persistReadUrlArtifact(session, entry.output, assertOwner, raw);
	if (persisted.artifactId) return { ...entry, artifactId: persisted.artifactId };
	if (persisted.failure) return { ...entry, artifactFailureDiagnostic: persisted.failure };
	return entry;
}

function cacheReadUrlEntry(session: ToolSession, requestedUrl: string, raw: boolean, entry: ReadUrlCacheEntry): void {
	// The failure applies only to the attempt that produced this result; a later tool call may retry the save,
	// while the current call never retries or links a late artifact. Keep the original entry object when it has no
	// failure so callers holding the cached entry observe the same cache identity.
	let cacheable = entry;
	if (entry.artifactFailureDiagnostic !== undefined) {
		const { artifactFailureDiagnostic: _artifactFailureDiagnostic, ...withoutFailure } = entry;
		cacheable = withoutFailure;
	}
	const cached = {
		entry: cacheable,
		artifactOwnerToken: session.getArtifactOwnerToken?.(),
		sessionId: session.getSessionId?.(),
		identityGeneration: session.getSessionIdentityGeneration?.(),
	};
	readUrlCache.set(getReadUrlCacheKey(session, requestedUrl, raw), cached);
	readUrlCache.set(getReadUrlCacheKey(session, entry.details.finalUrl, raw), cached);
	while (readUrlCache.size > READ_URL_CACHE_MAX_KEYS) {
		const oldest = readUrlCache.keys().next().value;
		if (oldest === undefined) break;
		readUrlCache.delete(oldest);
	}
}

async function buildReadUrlCacheEntry(
	session: ToolSession,
	params: { path: string; raw?: boolean },
	signal: AbortSignal | undefined,
	options: { ensureArtifact?: boolean; assertOwner: () => void },
): Promise<ReadUrlCacheEntry> {
	const { path: url, raw = false } = params;

	const effectiveTimeout = clampTimeout("fetch", 30);

	if (signal?.aborted) {
		throw new ToolAbortError();
	}

	const storage = session.settings.getStorage();
	const result = await renderUrl(url, effectiveTimeout, raw, session.settings, signal, storage);
	options.assertOwner();
	const built = buildUrlReadOutput(result, result.content);
	const persisted = options.ensureArtifact
		? await persistReadUrlArtifact(session, built.output, options.assertOwner, raw)
		: undefined;

	return {
		artifactId: persisted?.artifactId,
		...(persisted?.failure ? { artifactFailureDiagnostic: persisted.failure } : {}),
		details: {
			kind: "url",
			url: result.url,
			finalUrl: result.finalUrl,
			contentType: result.contentType,
			method: result.method,
			truncated: Boolean(result.truncated),
			notes: result.notes,
		},
		image: result.image,
		output: built.output,
		preambleChars: built.preambleChars,
		wrappedPreambleChars: built.wrappedPreambleChars,
	};
}

export async function loadReadUrlCacheEntry(
	session: ToolSession,
	params: { path: string; raw?: boolean },
	signal?: AbortSignal,
	options?: { ensureArtifact?: boolean; preferCached?: boolean },
): Promise<ReadUrlCacheEntry> {
	const assertOwner = captureToolArtifactOwner(session);
	const raw = params.raw ?? false;
	const cached = readUrlCache.get(getReadUrlCacheKey(session, params.path, raw));
	if (
		options?.preferCached &&
		cached &&
		cached.artifactOwnerToken === session.getArtifactOwnerToken?.() &&
		cached.sessionId === session.getSessionId?.() &&
		cached.identityGeneration === session.getSessionIdentityGeneration?.()
	) {
		const prepared = options.ensureArtifact
			? await ensureReadUrlCacheArtifact(session, cached.entry, assertOwner, raw)
			: cached.entry;
		assertOwner();
		const materialized = await materializeReadUrlCacheEntry(session, prepared);
		assertOwner();
		if (materialized) {
			cacheReadUrlEntry(session, params.path, raw, materialized);
			return materialized;
		}
	}

	const fresh = await buildReadUrlCacheEntry(session, params, signal, {
		ensureArtifact: options?.ensureArtifact,
		assertOwner,
	});
	assertOwner();
	cacheReadUrlEntry(session, params.path, raw, fresh);
	return fresh;
}

const UNTRUSTED_CONTENT_OPEN = "<untrusted-content>";
const UNTRUSTED_CONTENT_CLOSE = "</untrusted-content>";
export const WRAP_PREFIX_CHARS = `${UNTRUSTED_CONTENT_OPEN}\n`.length;
const WRAP_SUFFIX = `\n${UNTRUSTED_CONTENT_CLOSE}`;

export { escapeUntrustedContent, wrapUntrustedContent };

function isWrappedReadUrlOutput(output: string): boolean {
	return output.startsWith(`${UNTRUSTED_CONTENT_OPEN}\n`) && output.endsWith(WRAP_SUFFIX);
}

/**
 * Remove only the outer URL-output wrapper before line pagination. The content
 * remains escaped exactly as persisted; it is deliberately never unescaped.
 */
export function prepareReadUrlSelectorInput(
	output: string,
	preambleChars: number,
	wrappedPreambleChars?: number,
): { text: string; preambleChars: number } {
	if (!isWrappedReadUrlOutput(output)) return { text: output, preambleChars };
	const bodyEnd = output.length - WRAP_SUFFIX.length;
	return {
		text: output.slice(WRAP_PREFIX_CHARS, Math.max(WRAP_PREFIX_CHARS, bodyEnd)),
		preambleChars: Math.max(0, (wrappedPreambleChars ?? preambleChars) - WRAP_PREFIX_CHARS),
	};
}
interface BuiltUrlReadOutput {
	output: string;
	preambleChars: number;
	wrappedPreambleChars: number;
}

function buildReadUrlPreamble(
	result: Pick<FetchRenderResult, "finalUrl" | "contentType" | "method" | "notes">,
): string {
	let preamble = "";
	preamble += `URL: ${result.finalUrl}\n`;
	preamble += `Content-Type: ${result.contentType}\n`;
	preamble += `Method: ${result.method}\n`;
	if (result.notes.length > 0) {
		preamble += `Notes: ${result.notes.join("; ")}\n`;
	}
	preamble += "\n---\n\n";
	return preamble;
}

function buildUrlReadOutput(result: FetchRenderResult, content: string): BuiltUrlReadOutput {
	const preamble = buildReadUrlPreamble(result);
	const preambleChars = preamble.length;
	const output = `${preamble}${content}`;
	return {
		output,
		preambleChars,
		wrappedPreambleChars: WRAP_PREFIX_CHARS + escapeUntrustedContent(preamble).length,
	};
}

function partialTailOrigin(
	content: string,
	truncation: TruncationResult,
	direction: TruncationDirection,
): { line: number; bytes: number; sourceBytes: number } | undefined {
	if (direction === "head" || !truncation.lastLinePartial) return undefined;
	const trailingNewline = content.length > 0 && content.charCodeAt(content.length - 1) === 0x0a;
	const line = Math.max(1, truncation.totalLines - (trailingNewline ? 1 : 0));
	const lineEnd = trailingNewline ? content.length - 1 : content.length;
	const lineStart = content.lastIndexOf("\n", Math.max(0, lineEnd - 1)) + 1;
	const sourceBytes = Buffer.byteLength(content.slice(lineStart, lineEnd), "utf-8");
	// The legacy middle result wraps head + marker + partial tail, so its total
	// outputBytes cannot stand in for the retained tail line.
	const bytes =
		direction === "both"
			? Buffer.byteLength(truncation.content.slice(truncation.content.lastIndexOf("\n") + 1), "utf-8")
			: (truncation.outputBytes ?? truncation.totalBytes);
	return { line, bytes, sourceBytes };
}

export async function executeReadUrl(
	session: ToolSession,
	params: { path: string; raw?: boolean },
	signal?: AbortSignal,
	direction: TruncationDirection = "head",
): Promise<AgentToolResult<ReadUrlToolDetails>> {
	const assertOwner = captureToolArtifactOwner(session);
	let cacheEntry = await loadReadUrlCacheEntry(session, params, signal, { preferCached: true });
	assertOwner();
	// `head` intentionally retains the historical whole-output accounting so the
	// existing URL golden remains byte-identical. Non-head directions account for
	// and truncate only the body; preamble bytes/chars are never part of that cap.
	const effectiveDirection =
		direction !== "head" && cacheEntry.wrappedPreambleChars === undefined ? "head" : direction;
	const isWrappedOutput = isWrappedReadUrlOutput(cacheEntry.output);
	const preambleChars = isWrappedOutput
		? (cacheEntry.wrappedPreambleChars ??
			WRAP_PREFIX_CHARS + escapeUntrustedContent(buildReadUrlPreamble(cacheEntry.details)).length)
		: cacheEntry.preambleChars;
	const wrappedPrefix = isWrappedOutput ? WRAP_PREFIX_CHARS : 0;
	const wrappedSuffix = isWrappedOutput ? `\n${UNTRUSTED_CONTENT_CLOSE}` : "";
	const bodyEnd = cacheEntry.output.length - wrappedSuffix.length;
	const unwrappedOutput = isWrappedOutput
		? cacheEntry.output.slice(wrappedPrefix, Math.max(wrappedPrefix, bodyEnd))
		: cacheEntry.output;
	const truncationInput =
		effectiveDirection === "head"
			? unwrappedOutput
			: cacheEntry.output.slice(preambleChars, Math.max(preambleChars, bodyEnd));
	const truncation = truncateContent(truncationInput, {
		maxBytes: DEFAULT_MAX_BYTES,
		maxLines: FETCH_DEFAULT_MAX_LINES,
		direction: effectiveDirection,
		maskMultilineSecretFragments: !params.raw,
	});
	const partialTailLine = partialTailOrigin(truncationInput, truncation, effectiveDirection);
	const needsArtifact = truncation.truncated;
	if (needsArtifact && !cacheEntry.artifactId && !cacheEntry.artifactFailureDiagnostic) {
		cacheEntry = await ensureReadUrlCacheArtifact(session, cacheEntry, assertOwner, params.raw ?? false);
		assertOwner();
		cacheReadUrlEntry(session, params.path, params.raw ?? false, cacheEntry);
	}
	const prefix = cacheEntry.output.slice(0, preambleChars);
	const maskedPrefix =
		effectiveDirection !== "head" && !params.raw ? maskActiveMultilineSecretFragments(prefix) : prefix;
	const output =
		effectiveDirection !== "head" ? `${maskedPrefix}${truncation.content}${wrappedSuffix}` : truncation.content;
	const details: ReadUrlToolDetails = {
		...cacheEntry.details,
		truncated: Boolean(cacheEntry.details.truncated || needsArtifact),
	};

	const contentBlocks: Array<TextContent | ImageContent> = [
		{ type: "text", text: isWrappedOutput && effectiveDirection !== "head" ? output : wrapUntrustedContent(output) },
	];
	if (cacheEntry.image) {
		contentBlocks.push({ type: "image", data: cacheEntry.image.data, mimeType: cacheEntry.image.mimeType });
	}

	const resultBuilder = toolResult(details).content(contentBlocks).sourceUrl(details.finalUrl);
	if (needsArtifact) {
		resultBuilder.truncation(truncation, {
			direction: effectiveDirection === "both" ? "middle" : effectiveDirection === "last" ? "tail" : "head",
			artifactId: cacheEntry.artifactId,
			...(cacheEntry.artifactFailureDiagnostic && !cacheEntry.artifactId
				? { artifactFailureDiagnostic: cacheEntry.artifactFailureDiagnostic }
				: {}),
			...(effectiveDirection !== "head" ? { maxBytes: DEFAULT_MAX_BYTES } : {}),
			...(partialTailLine ? { startLine: partialTailLine.line, partialLine: partialTailLine } : {}),
		});
	} else if (cacheEntry.details.truncated) {
		const reportedText = effectiveDirection === "head" ? cacheEntry.output : truncationInput;
		const outputLines = reportedText.split("\n").length;
		const outputBytes = Buffer.byteLength(reportedText, "utf-8");
		const totalBytes = Math.max(outputBytes + 1, MAX_OUTPUT_CHARS + 1);
		const totalLines = outputLines + 1;
		resultBuilder.truncationFromText(reportedText, {
			direction: effectiveDirection === "both" ? "middle" : effectiveDirection === "last" ? "tail" : "head",
			totalLines,
			totalBytes,
			maxBytes: MAX_OUTPUT_CHARS,
		});
	}

	return resultBuilder.done();
}

// =============================================================================
// TUI Rendering
// =============================================================================

/** Count non-empty lines */
function countNonEmptyLines(text: string): number {
	return text.split("\n").filter(l => l.trim()).length;
}

/** Render URL read call (URL preview) */
export function renderReadUrlCall(
	args: { path?: string; url?: string; raw?: boolean },
	_options: RenderResultOptions,
	uiTheme: Theme = theme,
): Component {
	const url = args.path ?? args.url ?? "";
	const domain = getDomain(url);
	const path = truncate(url.replace(/^https?:\/\/[^/]+/, ""), 50, "…");
	const description = `${domain}${path ? ` ${path}` : ""}`.trim();
	const meta: string[] = [];
	if (args.raw) meta.push("raw");
	const text = renderStatusLine({ icon: "pending", title: "Read", description, meta }, uiTheme);
	return new Text(text, 0, 0);
}

/** Render URL read result with tree-based layout */
export function renderReadUrlResult(
	result: { content: Array<{ type: string; text?: string }>; details?: ReadUrlToolDetails; isError?: boolean },
	options: RenderResultOptions,
	uiTheme: Theme = theme,
): Component {
	const details = result.details;

	if (result.isError || !details) {
		const rawErrorText = result.content?.find(c => c.type === "text")?.text ?? "";
		const errorText = (rawErrorText || "No response data").replace(/^Error:\s*/, "");
		const urlText = details?.finalUrl ?? details?.url ?? "";
		const description = urlText ? `${getDomain(urlText)}${urlText.replace(/^https?:\/\/[^/]+/, "")}` : undefined;
		const header = renderStatusLine({ icon: "error", title: "Read", description }, uiTheme);
		const errorLines = errorText.split("\n").map(line => uiTheme.fg("error", replaceTabs(line)));
		const outputBlock = new CachedOutputBlock();
		return {
			render: (width: number) =>
				outputBlock.render({ header, state: "error", sections: [{ lines: errorLines }], width }, uiTheme),
			invalidate: () => outputBlock.invalidate(),
		};
	}

	const domain = getDomain(details.finalUrl);
	const path = truncate(details.finalUrl.replace(/^https?:\/\/[^/]+/, ""), 50, "…");
	const hasRedirect = details.url !== details.finalUrl;
	const hasNotes = details.notes.length > 0;
	const truncation = details.meta?.truncation;
	const truncated = Boolean(details.truncated || hasTruncatedOutput(truncation));

	const header = renderStatusLine(
		{
			icon: truncated ? "warning" : "success",
			title: "Read",
			description: `${domain}${path ? ` ${path}` : ""}`,
		},
		uiTheme,
	);

	const contentText = result.content[0]?.text ?? "";
	const contentBody = contentText.includes("---\n\n")
		? contentText.split("---\n\n").slice(1).join("---\n\n")
		: contentText;
	const lineCount = countNonEmptyLines(contentBody);
	const charCount = contentBody.trim().length;
	const contentLines = contentBody.split("\n").filter(l => l.trim());

	const metadataLines: string[] = [
		`${uiTheme.fg("muted", "Content-Type:")} ${details.contentType || "unknown"}`,
		`${uiTheme.fg("muted", "Method:")} ${details.method}`,
	];
	if (hasRedirect) {
		metadataLines.push(`${uiTheme.fg("muted", "Final URL:")} ${uiTheme.fg("mdLinkUrl", details.finalUrl)}`);
	}
	const lineLabel = `${lineCount} line${lineCount === 1 ? "" : "s"}`;
	metadataLines.push(`${uiTheme.fg("muted", "Lines:")} ${lineLabel}`);
	metadataLines.push(`${uiTheme.fg("muted", "Chars:")} ${charCount}`);
	if (truncated) {
		metadataLines.push(uiTheme.fg("warning", `${uiTheme.status.warning} Output truncated`));
		if (truncation?.artifactId) metadataLines.push(formatStyledArtifactReference(truncation.artifactId, uiTheme));
	}
	if (hasNotes) {
		metadataLines.push(`${uiTheme.fg("muted", "Notes:")} ${details.notes.join("; ")}`);
	}

	const outputBlock = new CachedOutputBlock();
	let lastExpanded: boolean | undefined;
	let contentPreviewLines: string[] | undefined;

	return {
		render: (width: number) => {
			const { expanded } = options;

			if (contentPreviewLines === undefined || lastExpanded !== expanded) {
				const previewLimit = expanded ? 12 : 3;
				const previewList = applyListLimit(contentLines, { headLimit: previewLimit });
				const previewLines = previewList.items.map(line => line.trimEnd());
				const remaining = Math.max(0, contentLines.length - previewList.items.length);
				contentPreviewLines =
					previewLines.length > 0
						? previewLines.map(line => uiTheme.fg("dim", line))
						: [uiTheme.fg("dim", "(no content)")];
				if (remaining > 0) {
					const hint = formatExpandHint(uiTheme, expanded, true);
					contentPreviewLines.push(uiTheme.fg("muted", `… ${remaining} more lines${hint ? ` ${hint}` : ""}`));
				}
				lastExpanded = expanded;
				outputBlock.invalidate();
			}

			return outputBlock.render(
				{
					header,
					state: truncated ? "warning" : "success",
					sections: [
						{ label: uiTheme.fg("toolTitle", "Metadata"), lines: metadataLines },
						{ label: uiTheme.fg("toolTitle", "Content Preview"), lines: contentPreviewLines },
					],
					width,
					applyBg: false,
				},
				uiTheme,
			);
		},
		invalidate: () => {
			outputBlock.invalidate();
			contentPreviewLines = undefined;
			lastExpanded = undefined;
		},
	};
}
