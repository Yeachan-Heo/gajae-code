/**
 * WebRouter Web Search Provider
 *
 * Runs the open-source WebRouter CLI (https://github.com/Nimbleway/webrouter)
 * through `uvx`. It needs no API key: WebRouter asks one keyless search backend
 * and moves on to the next when that one fails or returns nothing. The child gets
 * an allowlisted environment, so no key set for another tool reaches it.
 */
import * as path from "node:path";
import type { AuthStorage } from "@gajae-code/ai/core";
import { $credentialEnv, ptree } from "@gajae-code/utils";
import { withoutProjectEnv } from "@gajae-code/utils/shell-config";
import type { SearchResponse, SearchSource } from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { withHardTimeout } from "./utils";

/** Pinned exactly: the documented backend order belongs to this release. */
const WEBROUTER_PACKAGE = "webrouter==0.19.0";
/**
 * Runs the pinned CLI in-process after reading the query from stdin, so the query
 * never appears in the child's argv (readable through Linux /proc/<pid>/cmdline).
 */
const WEBROUTER_RUNNER = [
	"import sys",
	"from web_router.cli import run",
	"query = sys.stdin.buffer.read().decode('utf-8')",
	"sys.exit(run([*sys.argv[1:], '--', query]))",
].join("\n");
/** WebRouter's own deadline for one search, fallbacks between backends included. */
const WEBROUTER_TIMEOUT_SECONDS = 30;
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
const MAX_QUERY_CHARS = 2000;
/** Some backends return whole pages as the description. */
const MAX_SNIPPET_CHARS = 1000;
/** Exported for testing. Byte ceiling on the CLI's stdout, enforced while draining it. */
export const MAX_WEBROUTER_OUTPUT_BYTES = 1024 * 1024;
/** Whitespace, control, and format characters that remote text must not carry through. */
const UNSAFE_TEXT_RUN = /[\s\p{Cc}\p{Cf}]+/gu;
const UNSAFE_URL_CHAR = /[\s\p{Cc}\p{Cf}]/u;

/** What uv and an HTTPS client need, compared in upper case. Everything else is dropped. */
const CHILD_ENV_ALLOWLIST = new Set([
	"PATH",
	"HOME",
	"TMPDIR",
	"TEMP",
	"TMP",
	"LANG",
	"LC_ALL",
	// Windows: system libraries, and where uv keeps its cache and Pythons.
	"SYSTEMROOT",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"UV_CACHE_DIR",
	"UV_PYTHON_INSTALL_DIR",
	// Package mirrors.
	"UV_DEFAULT_INDEX",
	"UV_INDEX",
	"UV_INDEX_URL",
	// Certificates: UV_SYSTEM_CERTS replaces the deprecated UV_NATIVE_TLS.
	"UV_NATIVE_TLS",
	"UV_SYSTEM_CERTS",
]);

/**
 * Exported for testing. The child's environment: allowlisted names only, without
 * values a project `.env` declares, which could point uv at another package index.
 * PATH keeps absolute entries only, so nothing is found relative to a directory.
 */
export function buildChildEnv(env: Record<string, string | undefined>): Record<string, string> {
	const child: Record<string, string> = {};
	for (const [name, value] of Object.entries(withoutProjectEnv(env))) {
		const key = name.toUpperCase();
		if (value === undefined || !CHILD_ENV_ALLOWLIST.has(key)) continue;
		if (key === "PATH")
			child.PATH = value
				.split(path.delimiter)
				.filter(entry => path.isAbsolute(entry))
				.join(path.delimiter);
		else child[name] = value;
	}
	return child;
}

/** Exported for testing. The fixed `uvx` arguments; the query is supplied on stdin, never in argv. */
export function buildArgs(params: Pick<SearchParams, "recency">, numResults: number): string[] {
	const args = [
		"--python",
		">=3.11",
		"--from",
		WEBROUTER_PACKAGE,
		"python",
		"-c",
		WEBROUTER_RUNNER,
		"search",
		"-n",
		String(numResults),
		"--no-data-apis",
		"--timeout",
		String(WEBROUTER_TIMEOUT_SECONDS),
	];
	if (params.recency) args.push("--recency", params.recency);
	return args;
}

/** Exported for testing. Cut on code points so a surrogate pair is never split, and replace NUL. */
export function prepareQuery(query: string): string {
	return sliceCodePoints(query.replaceAll("\0", " "), MAX_QUERY_CHARS);
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

/** Cut a string at `max` code points without expanding all of it into an array. */
function sliceCodePoints(value: string, max: number): string {
	let index = 0;
	let count = 0;
	while (index < value.length && count < max) {
		const code = value.charCodeAt(index);
		const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
		index += code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
		count++;
	}
	return value.slice(0, index);
}

function malformedOutput(detail: string): never {
	throw new SearchProviderError("webrouter", `WebRouter returned malformed output (${detail})`, 502);
}

/** Collapse whitespace, control, and format characters in remote text to single spaces. */
function cleanText(value: unknown): string {
	return typeof value === "string" ? value.replace(UNSAFE_TEXT_RUN, " ").trim() : "";
}

/** Accept only absolute credential-free http(s) URLs without whitespace or control characters. */
function usableUrl(value: unknown): string | null {
	if (typeof value !== "string" || UNSAFE_URL_CHAR.test(value)) return null;
	const parsed = URL.parse(value);
	if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
	if (parsed.username || parsed.password) return null;
	return parsed.href;
}

/** Map one result row to a source, or null when the row has no http(s) URL to cite. */
function toSource(row: unknown): SearchSource | null {
	const result = asRecord(row);
	const url = usableUrl(result?.url);
	if (!result || !url) return null;
	const content = cleanText(result.description) || cleanText(result.content);
	const publishedDate = cleanText(result.published_date);
	const ageSeconds = dateToAgeSeconds(publishedDate);
	return {
		title: cleanText(result.title) || url,
		url,
		snippet: sliceCodePoints(content, MAX_SNIPPET_CHARS) || undefined,
		publishedDate: ageSeconds === undefined ? undefined : publishedDate,
		ageSeconds,
	};
}

function parseSources(stdout: string): SearchSource[] {
	let body: unknown;
	try {
		body = JSON.parse(stdout);
	} catch {
		malformedOutput("invalid JSON");
	}
	const rows = asRecord(body)?.results;
	if (!Array.isArray(rows)) malformedOutput("results must be an array");
	const sources: SearchSource[] = [];
	for (const row of rows) {
		const source = toSource(row);
		if (source) sources.push(source);
	}
	// Rows with nothing citable are a failure, so the fallback chain runs; `results: []` is a no-hit answer.
	if (rows.length > 0 && sources.length === 0) malformedOutput("no result has an http(s) URL");
	return sources;
}

/** This process's environment, with the PATH that the user set rather than one a project `.env` declares. */
function launcherEnv(): Record<string, string | undefined> {
	const entries = Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH");
	return { ...Object.fromEntries(entries), PATH: $credentialEnv("PATH") };
}

class OutputTooLargeError extends Error {}

/** Drain a child's stdout as text, stopping as soon as the byte ceiling is crossed. */
async function readBoundedText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let totalBytes = 0;
	let text = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) throw new OutputTooLargeError();
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		return text;
	} finally {
		reader.releaseLock();
	}
}

function spawnWebRouter(uvx: string, args: string[], env: Record<string, string>, signal: AbortSignal, query: Buffer) {
	try {
		return ptree.spawn([uvx, ...args], {
			// Outside the project, and not a directory that its `.env` can choose (as TMPDIR would be).
			cwd: path.dirname(uvx),
			env,
			signal,
			// The query goes over stdin, keeping it out of the child's argv on shared procfs hosts.
			stdin: query,
			// Only diagnostics need the bounded tail; a noisy child must not grow parent memory.
			stderrRetention: "tail",
		});
	} catch {
		throw new SearchProviderError("webrouter", "WebRouter could not be started", 502);
	}
}

/** Run the CLI and return its stdout. Errors are fixed text: stderr and spawn errors can echo the query. */
async function runWebRouter(
	args: string[],
	env: Record<string, string>,
	query: string,
	signal?: AbortSignal,
): Promise<string> {
	signal?.throwIfAborted();
	// On Windows only the real executable: a .cmd shim would reroute arguments through cmd.exe.
	const uvx = Bun.which(process.platform === "win32" ? "uvx.exe" : "uvx", { PATH: env.PATH ?? "" });
	if (!uvx) {
		throw new SearchProviderError(
			"webrouter",
			"WebRouter needs uv: uvx was not found on PATH. Install it from https://docs.astral.sh/uv/",
		);
	}

	const deadline = withHardTimeout(signal, "cli");
	using child = spawnWebRouter(uvx, args, env, deadline, Buffer.from(query, "utf8"));
	const exited = child.exited.then(
		() => undefined,
		() => undefined,
	);

	let stdout = "";
	let outputTooLarge = false;
	try {
		stdout = await readBoundedText(child.stdout, MAX_WEBROUTER_OUTPUT_BYTES);
	} catch (err) {
		if (err instanceof OutputTooLargeError) outputTooLarge = true;
		// Any other read error came from a killed child; reported from the exit state below.
	}
	if (outputTooLarge) {
		child.kill();
		await exited;
	}
	signal?.throwIfAborted();
	if (deadline.aborted) throw new SearchProviderError("webrouter", "WebRouter search timed out", 504);
	if (outputTooLarge) {
		throw new SearchProviderError("webrouter", `WebRouter output exceeded ${MAX_WEBROUTER_OUTPUT_BYTES} bytes`, 502);
	}
	await exited;
	if (child.exitCode !== 0) {
		throw new SearchProviderError(
			"webrouter",
			`WebRouter search failed (exit code ${child.exitCode ?? "unknown"}): no search backend answered, or uv could not download ${WEBROUTER_PACKAGE}`,
			502,
		);
	}
	return stdout;
}

/** Execute a WebRouter web search. */
export async function searchWebRouter(
	params: Pick<SearchParams, "query" | "recency" | "limit" | "numSearchResults" | "signal">,
	env: Record<string, string | undefined> = launcherEnv(),
): Promise<SearchResponse> {
	const requested = params.numSearchResults ?? params.limit;
	const numResults = Math.floor(clampNumResults(requested, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS));
	const stdout = await runWebRouter(
		buildArgs(params, numResults),
		buildChildEnv(env),
		prepareQuery(params.query),
		params.signal,
	);
	return { provider: "webrouter", sources: parseSources(stdout).slice(0, numResults) };
}

/** Search provider for WebRouter. Keyless, so always available once selected; a missing `uvx` is reported by the search. */
export class WebRouterProvider extends SearchProvider {
	readonly id = "webrouter";
	readonly label = "WebRouter";

	isAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchWebRouter(params);
	}
}
