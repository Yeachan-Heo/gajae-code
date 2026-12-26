import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentState } from "@gajae-code/agent-core";
import { toolParametersOwnIntentField } from "@gajae-code/ai/utils/intent-field";
import {
	APP_NAME,
	isCredentialKey,
	isEnoent,
	isFsError,
	logger,
	postmortem,
	redactCrashSecrets,
	redactCrashSecretsPreservingLines,
} from "@gajae-code/utils";
import { getResolvedThemeColors, getThemeExportColors } from "../../modes/theme/theme";
import {
	BOUNDED_RESUME_TRANSCRIPT_MAX_BYTES,
	RESUME_TRANSCRIPT_MAX_BYTES,
	SessionManager,
	SessionSnapshotSourceChangedError,
	SessionTranscriptBoundedOpenError,
	SessionTranscriptOversizedError,
} from "../../session/session-manager";
import { writeUserRequestedFile } from "../../tools/workspace-confine";
import { cssColorOrFallback } from "./css-color";
import {
	createHtmlExportTempFile,
	openExistingHtmlExportOutput,
	openHtmlExportDestination,
	removeHtmlExportTempFile,
} from "./html-export-destination";
// Pre-generated template (created by scripts/generate-template.ts at publish time)
import { TEMPLATE } from "./template.generated";

export interface ExportOptions {
	outputPath?: string;
	themeName?: string;
}

/** Parse a color string to RGB values. */
function parseColor(color: string): { r: number; g: number; b: number } | undefined {
	const hexMatch = color.match(/^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/);
	if (hexMatch) {
		return {
			r: Number.parseInt(hexMatch[1], 16),
			g: Number.parseInt(hexMatch[2], 16),
			b: Number.parseInt(hexMatch[3], 16),
		};
	}
	const rgbMatch = color.match(/^rgb\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/);
	if (rgbMatch) {
		return {
			r: Number.parseInt(rgbMatch[1], 10),
			g: Number.parseInt(rgbMatch[2], 10),
			b: Number.parseInt(rgbMatch[3], 10),
		};
	}
	return undefined;
}

/** Calculate relative luminance of a color (0-1, higher = lighter). */
function getLuminance(r: number, g: number, b: number): number {
	const toLinear = (c: number) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** Adjust color brightness. */
function adjustBrightness(color: string, factor: number): string {
	const parsed = parseColor(color);
	if (!parsed) return color;
	const adjust = (c: number) => Math.min(255, Math.max(0, Math.round(c * factor)));
	return `rgb(${adjust(parsed.r)}, ${adjust(parsed.g)}, ${adjust(parsed.b)})`;
}

/** Derive export background colors from a base color. */
function deriveExportColors(baseColor: string): { pageBg: string; cardBg: string; infoBg: string } {
	const parsed = parseColor(baseColor);
	if (!parsed) {
		return { pageBg: "rgb(24, 24, 30)", cardBg: "rgb(30, 30, 36)", infoBg: "rgb(60, 55, 40)" };
	}

	const luminance = getLuminance(parsed.r, parsed.g, parsed.b);
	if (luminance > 0.5) {
		return {
			pageBg: adjustBrightness(baseColor, 0.96),
			cardBg: baseColor,
			infoBg: `rgb(${Math.min(255, parsed.r + 10)}, ${Math.min(255, parsed.g + 5)}, ${Math.max(0, parsed.b - 20)})`,
		};
	}
	return {
		pageBg: adjustBrightness(baseColor, 0.7),
		cardBg: adjustBrightness(baseColor, 0.85),
		infoBg: `rgb(${Math.min(255, parsed.r + 20)}, ${Math.min(255, parsed.g + 15)}, ${parsed.b})`,
	};
}

/** Generate CSS custom properties for theme. */
async function generateThemeVars(themeName?: string): Promise<string> {
	const colors = await getResolvedThemeColors(themeName);
	const lines: string[] = [];
	for (const [key, value] of Object.entries(colors)) {
		lines.push(`--${key}: ${cssColorOrFallback(value, "transparent")};`);
	}

	const themeExport = await getThemeExportColors(themeName);
	const userMessageBg = colors.userMessageBg || "#343541";
	const derived = deriveExportColors(userMessageBg);

	lines.push(`--body-bg: ${cssColorOrFallback(themeExport.pageBg, derived.pageBg)};`);
	lines.push(`--container-bg: ${cssColorOrFallback(themeExport.cardBg, derived.cardBg)};`);
	lines.push(`--info-bg: ${cssColorOrFallback(themeExport.infoBg, derived.infoBg)};`);

	return lines.join(" ");
}

class Base64StreamEncoder {
	#carry = Buffer.alloc(0);

	write(value: string): string {
		const incoming = Buffer.from(value, "utf8");
		const bytes = this.#carry.byteLength === 0 ? incoming : Buffer.concat([this.#carry, incoming]);
		const completeLength = bytes.byteLength - (bytes.byteLength % 3);
		this.#carry = bytes.subarray(completeLength);
		return completeLength === 0 ? "" : bytes.subarray(0, completeLength).toString("base64");
	}

	finish(): string {
		const final = this.#carry.toString("base64");
		this.#carry = Buffer.alloc(0);
		return final;
	}
}

async function canonicalizeExportPath(target: string, symlinks = new Set<string>()): Promise<string> {
	const resolved = path.resolve(target);
	const tail: string[] = [];
	let current = resolved;
	while (true) {
		try {
			const real = await fs.realpath(current);
			return tail.length === 0 ? real : path.join(real, ...tail.reverse());
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		const stat = await fs.lstat(current).catch(error => {
			if (isEnoent(error)) return undefined;
			throw error;
		});
		if (stat?.isSymbolicLink()) {
			if (symlinks.has(current)) throw new Error("HTML export path contains a symlink loop");
			const linkTarget = await fs.readlink(current);
			return canonicalizeExportPath(
				path.resolve(path.dirname(current), linkTarget, ...tail.slice().reverse()),
				new Set([...symlinks, current]),
			);
		}
		const parent = path.dirname(current);
		if (parent === current) return resolved;
		tail.push(path.basename(current));
		current = parent;
	}
}

async function assertExportDoesNotAliasSource(sourcePath: string, outputPath: string): Promise<void> {
	const sourceResolvedPath = await canonicalizeExportPath(sourcePath);
	const outputResolvedPath = await canonicalizeExportPath(outputPath);
	if (sourceResolvedPath === outputResolvedPath)
		throw new Error("HTML export output must not overwrite the source transcript");

	const sourceIdentity = await fs.stat(sourcePath).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	const outputIdentity = await fs.stat(outputPath).catch(error => {
		if (isEnoent(error)) return undefined;
		throw error;
	});
	if (
		sourceIdentity &&
		outputIdentity &&
		sourceIdentity.dev === outputIdentity.dev &&
		sourceIdentity.ino === outputIdentity.ino
	)
		throw new Error("HTML export output must not overwrite the source transcript");
}

const HTML_EXPORT_SOURCE_OPEN_FLAGS =
	syncFs.constants.O_RDONLY |
	syncFs.constants.O_NONBLOCK |
	(process.platform === "win32" ? 0 : (syncFs.constants.O_NOFOLLOW ?? 0));

function sameFileIdentity(left: syncFs.BigIntStats, right: syncFs.BigIntStats): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

async function openHtmlExportDescriptors(
	sourcePath: string | undefined,
	outputPath: string,
): Promise<{ source: number | undefined; destination: number }> {
	let source: number | undefined;
	let destination: number | undefined;
	try {
		if (sourcePath) {
			try {
				source = syncFs.openSync(sourcePath, HTML_EXPORT_SOURCE_OPEN_FLAGS);
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			await assertExportDoesNotAliasSource(sourcePath, outputPath);
		}
		destination = openHtmlExportDestination(outputPath);
		if (source !== undefined) {
			const sourceIdentity = syncFs.fstatSync(source, { bigint: true });
			const destinationIdentity = syncFs.fstatSync(destination, { bigint: true });
			if (sameFileIdentity(sourceIdentity, destinationIdentity))
				throw new Error("HTML export output must not overwrite the source transcript");
		}
		syncFs.ftruncateSync(destination, 0);
		return { source, destination };
	} catch (error) {
		if (destination !== undefined) syncFs.closeSync(destination);
		if (source !== undefined) syncFs.closeSync(source);
		throw error;
	}
}

/**
 * Like {@link openHtmlExportDescriptors}, but opens a sibling temp file to write instead of the
 * output, which is only opened (never written) to compare its identity with the source.
 */
async function openAtomicHtmlExportDescriptors(
	sourcePath: string | undefined,
	outputPath: string,
): Promise<{ source: number | undefined; temp: { path: string; fd: number } }> {
	let source: number | undefined;
	let existing: number | undefined;
	let temp: { path: string; fd: number } | undefined;
	try {
		if (sourcePath) {
			try {
				source = syncFs.openSync(sourcePath, HTML_EXPORT_SOURCE_OPEN_FLAGS);
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			await assertExportDoesNotAliasSource(sourcePath, outputPath);
		}
		existing = openExistingHtmlExportOutput(outputPath);
		if (source !== undefined && existing !== undefined) {
			const sourceIdentity = syncFs.fstatSync(source, { bigint: true });
			const existingIdentity = syncFs.fstatSync(existing, { bigint: true });
			if (sameFileIdentity(sourceIdentity, existingIdentity))
				throw new Error("HTML export output must not overwrite the source transcript");
		}
		temp = createHtmlExportTempFile(outputPath);
		return { source, temp };
	} catch (error) {
		if (temp !== undefined) {
			syncFs.closeSync(temp.fd);
			removeHtmlExportTempFile(temp.path);
		}
		if (source !== undefined) syncFs.closeSync(source);
		throw error;
	} finally {
		if (existing !== undefined) syncFs.closeSync(existing);
	}
}

/** A regular file, or nothing yet: a temp file renamed over it replaces it without side effects. */
function isRegularOrMissingOutput(outputPath: string): boolean {
	try {
		return syncFs.lstatSync(outputPath).isFile();
	} catch (error) {
		if (isEnoent(error)) return true;
		throw error;
	}
}

async function writeSessionHtml(
	sm: SessionManager,
	state: AgentState | undefined,
	outputPath: string,
	themeName?: string,
): Promise<void> {
	const themeVars = await generateThemeVars(themeName);
	const themedTemplate = TEMPLATE.replace("<theme-vars/>", () => `<style>:root { ${themeVars} }</style>`);
	const marker = "{{SESSION_DATA}}";
	const markerOffset = themedTemplate.indexOf(marker);
	if (markerOffset < 0) throw new Error("HTML export template is missing the session-data marker");
	const intentOwnedTools = state?.tools
		?.filter(tool => toolParametersOwnIntentField(tool.parameters))
		.map(tool => tool.name);
	const sourcePath = sm.getSessionFile();
	const writePayload = (sink: Bun.FileSink): void => {
		const encoder = new Base64StreamEncoder();
		const writeEncoded = (value: string): void => {
			const encoded = encoder.write(value);
			if (encoded) sink.write(encoded);
		};
		sink.write(themedTemplate.slice(0, markerOffset));
		writeEncoded(`{"header":${sessionEmbedJson(sm.getHeader())},"entries":[`);
		let first = true;
		sm.visitEntriesForExport(entry => {
			writeEncoded(`${first ? "" : ","}${sessionEmbedJson(entry)}`);
			first = false;
		});
		writeEncoded(`],"leafId":${sessionEmbedJson(sm.getLeafId())}`);
		if (state?.systemPrompt !== undefined)
			writeEncoded(`,"systemPrompt":${sessionEmbedJson(state.systemPrompt.join("\n\n"))}`);
		if (state?.tools !== undefined)
			writeEncoded(
				`,"tools":${sessionEmbedJson(state.tools.map(tool => ({ name: tool.name, description: tool.description })))}`,
			);
		if (intentOwnedTools !== undefined) writeEncoded(`,"intentOwnedTools":${sessionEmbedJson(intentOwnedTools)}`);
		writeEncoded("}");
		const final = encoder.finish();
		if (final) sink.write(final);
		sink.write(themedTemplate.slice(markerOffset + marker.length));
	};
	// A bounded snapshot streams its transcript while writing and can fail midway, so it writes a
	// temp file and renames it over a regular (or missing) output, keeping any previous export.
	// Every other export writes the output in place, as before.
	if (sm.isBoundedReadOnlySnapshot() && isRegularOrMissingOutput(outputPath)) {
		await writeSessionHtmlAtomically(sourcePath, outputPath, writePayload);
		return;
	}
	const descriptors = await openHtmlExportDescriptors(sourcePath, outputPath);
	const sink = Bun.file(descriptors.destination).writer();
	try {
		writePayload(sink);
		await sink.end();
	} catch (error) {
		await sink.end();
		throw error;
	} finally {
		if (descriptors.source !== undefined) syncFs.closeSync(descriptors.source);
		syncFs.closeSync(descriptors.destination);
	}
}

async function writeSessionHtmlAtomically(
	sourcePath: string | undefined,
	outputPath: string,
	writePayload: (sink: Bun.FileSink) => void,
): Promise<void> {
	const descriptors = await openAtomicHtmlExportDescriptors(sourcePath, outputPath);
	const tempPath = descriptors.temp.path;
	const unregisterTempCleanup = postmortem.register("html-export-temp", () => {
		try {
			removeHtmlExportTempFile(tempPath);
		} catch (error) {
			// Shutdown cleanup must not throw; the leftover is an owner-only dot file beside the output.
			logger.warn("Failed to remove an unfinished HTML export temp file", {
				code: isFsError(error) ? error.code : "unknown",
			});
		}
	});
	let tempOpen = true;
	let published = false;
	const sink = Bun.file(descriptors.temp.fd).writer();
	let sinkEnded = false;
	try {
		writePayload(sink);
		sinkEnded = true;
		await sink.end();
		tempOpen = false;
		syncFs.closeSync(descriptors.temp.fd);
		syncFs.renameSync(tempPath, outputPath);
		published = true;
	} catch (error) {
		if (!sinkEnded) await sink.end();
		throw error;
	} finally {
		if (descriptors.source !== undefined) syncFs.closeSync(descriptors.source);
		if (tempOpen) syncFs.closeSync(descriptors.temp.fd);
		if (!published) {
			try {
				removeHtmlExportTempFile(tempPath);
			} catch {
				// Never mask the export failure; the temp file is an owner-only dot file beside the output.
			}
		}
		unregisterTempCleanup();
	}
}

/**
 * Own `__proto__` stays a data property; a normal object would turn that assignment into the prototype.
 * Credential keys mask every JSON value, and string values are scrubbed directly so JSON escaping
 * cannot turn ordinary quote characters into credential-value delimiters.
 */
function redactJsonValue(value: unknown): unknown {
	if (typeof value === "string") return redactCrashSecretsPreservingLines(value);
	if (Array.isArray(value)) {
		const isFlatKeyValueArray =
			value.length > 0 &&
			value.length % 2 === 0 &&
			value.every((item, index) => index % 2 === 1 || typeof item === "string");
		if (isFlatKeyValueArray) {
			return value.map((item, index) => {
				if (index % 2 === 1) {
					const key = value[index - 1];
					if (typeof key === "string" && isCredentialKey(key)) return "«redacted»";
				}
				return redactJsonValue(item);
			});
		}
		return value.map(item => redactJsonValue(item));
	}
	if (value === null || typeof value !== "object") return value;
	const source = value as Record<string, unknown>;
	const sourceKeys = Object.keys(source);
	let hasCredentialHeaderName = false;
	let hasHeaderValue = false;
	for (const key of sourceKeys) {
		const field = key.toLowerCase();
		if (field === "value" || field === "values") hasHeaderValue = true;
		if (field !== "name" && field !== "key") continue;
		const headerName = source[key];
		if (typeof headerName === "string" && isCredentialKey(headerName)) hasCredentialHeaderName = true;
	}
	const redactHeaderValue = hasCredentialHeaderName && hasHeaderValue;
	const redacted = Object.create(null) as Record<string, unknown>;
	const nextSuffixByKey = new Map<string, number>();
	for (const key of sourceKeys) {
		const redactedKey = uniqueJsonObjectKey(redacted, redactCrashSecrets(key), nextSuffixByKey);
		const field = key.toLowerCase();
		if (redactHeaderValue && (field === "value" || field === "values")) {
			const headerValue = source[key];
			redacted[redactedKey] =
				field === "values" && Array.isArray(headerValue) ? headerValue.map(() => "«redacted»") : "«redacted»";
		} else {
			redacted[redactedKey] = redactKeyedValue(key, source[key]);
		}
	}
	return redacted;
}

// Resume after the last collision for this base key rather than rescanning prior suffixes.
function uniqueJsonObjectKey(
	target: Record<string, unknown>,
	key: string,
	nextSuffixByKey: Map<string, number>,
): string {
	if (!Object.hasOwn(target, key)) return key;
	let suffix = nextSuffixByKey.get(key) ?? 2;
	let candidate = `${key}#${suffix}`;
	while (Object.hasOwn(target, candidate)) {
		suffix += 1;
		candidate = `${key}#${suffix}`;
	}
	nextSuffixByKey.set(key, suffix + 1);
	return candidate;
}

function redactKeyedValue(key: string, value: unknown): unknown {
	// A recognized key is authoritative for every JSON type, including a short
	// string, a number, an array, or a nested object.
	if (isCredentialKey(key)) return "«redacted»";
	return typeof value === "string" ? redactCrashSecretsPreservingLines(value) : redactJsonValue(value);
}

/** Drop hidden video data before the JSON clone so even large extracts never enter the export string. */
function omitPrivateVideoData(key: string, value: unknown): unknown {
	if (!value || typeof value !== "object") return value;
	if (Array.isArray(value) && (key === "items" || key === "replacementHistory")) {
		return value.filter(item => item?.type !== "video_read_call_output");
	}
	const record = value as Record<string, unknown>;
	if (record.type === "video" && typeof record.videoId === "string") {
		return { type: record.type, videoId: record.videoId, mimeType: record.mimeType };
	}
	if (record.type === "video_read" && key === "providerMetadata" && "output" in record) {
		return { type: record.type, execution: record.execution, output: {} };
	}
	return value;
}

function sessionEmbedJson(value: unknown): string {
	return JSON.stringify(redactJsonValue(JSON.parse(JSON.stringify(value, omitPrivateVideoData))));
}

/** Export session to HTML using SessionManager and AgentState. */
export async function exportSessionToHtml(
	sm: SessionManager,
	state?: AgentState,
	options?: ExportOptions | string,
): Promise<string> {
	const opts: ExportOptions = typeof options === "string" ? { outputPath: options } : options || {};

	const sessionFile = sm.getSessionFile();
	if (!sessionFile) throw new Error("Cannot export in-memory session to HTML");

	const outputPath = opts.outputPath || `${APP_NAME}-session-${path.basename(sessionFile, ".jsonl")}.html`;
	const write = (file: string) => writeSessionHtml(sm, state, file, opts.themeName);
	await writeUserRequestedFile(outputPath, write);
	return outputPath;
}

/** Export session file to HTML (standalone). */
export async function exportFromFile(inputPath: string, options?: ExportOptions | string): Promise<string> {
	const opts: ExportOptions = typeof options === "string" ? { outputPath: options } : options || {};
	const outputPath = opts.outputPath || `${APP_NAME}-session-${path.basename(inputPath, ".jsonl")}.html`;

	if (!(await Bun.file(inputPath).exists())) throw new Error(`File not found: ${inputPath}`);
	await assertExportDoesNotAliasSource(inputPath, outputPath);

	// Another process may be writing this session: export reads a detached snapshot and
	// never writes to the transcript or its artifact directory. Transcripts above the
	// eager-load cap stream from sidecars kept in a private cache that close() removes.
	let sm: SessionManager;
	try {
		sm = await SessionManager.openReadOnlySnapshot(inputPath);
	} catch (err) {
		if (isEnoent(err)) throw new Error(`File not found: ${inputPath}`);
		if (err instanceof SessionTranscriptOversizedError) {
			// Windows lacks the owner-only private sidecar cache, so the eager cap is its limit.
			const limit = process.platform === "win32" ? RESUME_TRANSCRIPT_MAX_BYTES : BOUNDED_RESUME_TRANSCRIPT_MAX_BYTES;
			throw new Error(
				`Session transcript is too large to export (${err.size} bytes; limit ${limit} bytes): ${inputPath}`,
			);
		}
		if (err instanceof SessionTranscriptBoundedOpenError) {
			// A concurrent writer, not the transcript's shape. An unterminated last line may also be
			// a write a crash cut off, which no retry repairs, so the message names both causes.
			if (err.reason === "bounded_first_open_descriptor_changed")
				throw new Error(
					`Session transcript changed while it was being read (${err.reason}); retry when the session is idle: ${inputPath}`,
				);
			if (err.reason === "bounded_scan_unterminated")
				throw new Error(
					`Session transcript's last line is incomplete (${err.reason}): it is still being written, so retry when the session is idle, or an earlier write was interrupted, which retrying does not fix: ${inputPath}`,
				);
			throw new Error(
				`Session transcript is too large to export in full (${err.size} bytes; limit ${RESUME_TRANSCRIPT_MAX_BYTES} bytes) and cannot be streamed (${err.reason}); only linear, compacted transcripts without patch records can be: ${inputPath}`,
			);
		}
		throw err;
	}

	try {
		await writeSessionHtml(sm, undefined, outputPath, opts.themeName);
		return outputPath;
	} catch (err) {
		if (err instanceof SessionSnapshotSourceChangedError)
			throw new Error(
				`Session transcript was replaced or truncated while it was being exported; retry when the session is idle: ${inputPath}`,
			);
		throw err;
	} finally {
		await sm.close();
	}
}
