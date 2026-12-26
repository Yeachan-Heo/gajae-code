import { YAML } from "bun";
import { truncate } from "./format";
import * as logger from "./logger";

const HTML_COMMENT_OPEN = "<!--";
const HTML_COMMENT_CLOSE = "-->";

// One forward scan. `/<!--[\s\S]*?-->/g` retries every unterminated opener
// against the rest of the input, which is quadratic in the opener count.
// An opener with no later close does not match, so that tail stays unchanged.
function stripHtmlComments(content: string): string {
	const parts: string[] = [];
	let from = 0;
	let i = 0;
	const n = content.length;
	while (i < n) {
		const start = content.indexOf(HTML_COMMENT_OPEN, i);
		if (start < 0) break;
		const end = content.indexOf(HTML_COMMENT_CLOSE, start + HTML_COMMENT_OPEN.length);
		if (end < 0) break;
		if (start > from) parts.push(content.slice(from, start));
		from = end + HTML_COMMENT_CLOSE.length;
		i = from;
	}
	if (from === 0) return content;
	if (from < n) parts.push(content.slice(from));
	return parts.join("");
}

function stripLooseScalarTrailingCommas(metadata: string): string {
	return metadata
		.split("\n")
		.map(line => {
			const match = line.match(/^(\s*[\w-]+\s*:\s+)(.+),(\s*)$/);
			if (!match || /^[[{|>]/.test(match[2].trimStart())) return line;
			return `${match[1]}${match[2]}${match[3]}`;
		})
		.join("\n");
}

function asFrontmatterRecord(parsed: unknown): Record<string, unknown> | null {
	if (parsed === null) return null;
	if (typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("YAML frontmatter root must be an object");
	}
	const prototype = Object.getPrototypeOf(parsed);
	if (prototype !== Object.prototype && prototype !== null) {
		throw new Error("YAML frontmatter root must be an object");
	}
	return parsed as Record<string, unknown>;
}

function parseYamlMetadata(metadata: string): Record<string, unknown> | null {
	const normalized = metadata.replaceAll("\t", "  ");
	try {
		return asFrontmatterRecord(YAML.parse(normalized));
	} catch (strictError) {
		const loose = stripLooseScalarTrailingCommas(normalized);
		if (loose === normalized) throw strictError;
		try {
			return asFrontmatterRecord(YAML.parse(loose));
		} catch {
			throw strictError;
		}
	}
}

/** Convert kebab-case to camelCase (e.g. "thinking-level" -> "thinkingLevel") */
function kebabToCamel(key: string): string {
	if (!key.includes("-")) return key;
	return key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

/** Recursively normalize object keys from kebab-case to camelCase */
function normalizeKeys<T>(obj: T): T {
	if (obj === null || typeof obj !== "object") return obj;
	if (Array.isArray(obj)) {
		let changed = false;
		const out: unknown[] = new Array(obj.length);
		for (let i = 0; i < obj.length; i++) {
			const v = obj[i];
			const nv = normalizeKeys(v);
			out[i] = nv;
			if (nv !== v) changed = true;
		}
		return (changed ? (out as unknown) : obj) as T;
	}
	let changed = false;
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
		const nk = key.includes("-") ? kebabToCamel(key) : key;
		const nv = normalizeKeys(value);
		// Assignment would route "__proto__" through Object.prototype's setter.
		if (nk === "__proto__") {
			Object.defineProperty(result, nk, { value: nv, writable: true, enumerable: true, configurable: true });
		} else {
			result[nk] = nv;
		}
		if (nk !== key || nv !== value) changed = true;
	}
	return (changed ? result : obj) as T;
}

export class FrontmatterError extends Error {
	constructor(
		error: Error,
		readonly source?: unknown,
	) {
		super(`Failed to parse YAML frontmatter (${source}): ${error.message}`, { cause: error });
		this.name = "FrontmatterError";
	}

	toString(): string {
		// Format the error with stack and detail, including the error message, stack, and source if present
		const details: string[] = [this.message];
		if (this.source !== undefined) {
			details.push(`Source: ${JSON.stringify(this.source)}`);
		}
		if (this.cause && typeof this.cause === "object" && "stack" in this.cause && this.cause.stack) {
			details.push(`Stack:\n${this.cause.stack}`);
		} else if (this.stack) {
			details.push(`Stack:\n${this.stack}`);
		}
		return details.join("\n\n");
	}
}

/** Parse frontmatter metadata with the same tab normalization and loose-YAML fallback as parseFrontmatter. */
export function parseFrontmatterMetadata(metadata: string): Record<string, unknown> | null {
	return parseYamlMetadata(stripHtmlComments(metadata));
}

export interface FrontmatterOptions {
	/** Source of the content (alias: source) */
	location?: unknown;
	/** Source of the content (alias for location) */
	source?: unknown;
	/** Fallback frontmatter values */
	fallback?: Record<string, unknown>;
	/** Normalize the content */
	normalize?: boolean;
	/** Level of error handling */
	level?: "off" | "warn" | "fatal";
}

/**
 * Parse YAML frontmatter from markdown content
 * Returns { frontmatter, body } where body has frontmatter stripped
 */
export function parseFrontmatter(
	content: string,
	options?: FrontmatterOptions,
): { frontmatter: Record<string, unknown>; body: string } {
	const { location, source, fallback, normalize = true, level = "warn" } = options ?? {};
	const loc = location ?? source;
	const frontmatter: Record<string, unknown> = { ...fallback };

	// Normalize away a leading UTF-8 BOM and CRLF line endings before matching so
	// a BOM-prefixed but otherwise valid document is still recognized as
	// frontmatter (BOM-prefixed Markdown is common on Windows-authored files).
	const normalized = normalize ? stripHtmlComments(content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")) : content;
	// A frontmatter block opens with a line that is exactly `---` (trailing
	// spaces/tabs allowed). A bare `----` banner or a `--- text` heading is not
	// an opener, so a document without frontmatter keeps its body intact rather
	// than having content silently consumed by the fixed-offset slicing below.
	const open = normalized.match(/^---[ \t]*(?:\n|$)/);
	if (!open) {
		return { frontmatter, body: normalized };
	}

	// The block closes at the next line that is exactly `---`. Searching from the
	// end of the opening `---` (offset 3, not the whole opener) keeps an empty
	// block (`---\n---`) matching as empty frontmatter.
	const afterOpen = normalized.slice(3);
	const close = afterOpen.match(/\n---[ \t]*(?:\n|$)/);
	if (!close || close.index === undefined) {
		return { frontmatter, body: normalized };
	}

	const metadata = afterOpen.slice(open[0].length - 3, close.index);
	const body = afterOpen.slice(close.index + close[0].length).trim();

	try {
		// Replace tabs with spaces for YAML compatibility, use failsafe mode for robustness
		const loaded = parseYamlMetadata(metadata);
		return { frontmatter: normalizeKeys({ ...frontmatter, ...loaded }), body };
	} catch (error) {
		const err = new FrontmatterError(
			error instanceof Error ? error : new Error(`YAML: ${error}`),
			loc ?? `Inline '${truncate(content, 64)}'`,
		);
		if (level === "warn" || level === "fatal") {
			logger.warn("Failed to parse YAML frontmatter", { err: err.toString() });
		}
		if (level === "fatal") {
			throw err;
		}

		// Simple YAML parsing - just key: value pairs
		for (const line of metadata.split("\n")) {
			const match = line.match(/^([\w-]+):\s*(.*)$/);
			if (match) {
				frontmatter[match[1]] = match[2].trim();
			}
		}

		return { frontmatter: normalizeKeys(frontmatter) as Record<string, unknown>, body };
	}
}
