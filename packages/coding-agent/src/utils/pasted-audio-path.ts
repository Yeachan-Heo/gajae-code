import * as path from "node:path";
import { audioMimeType } from "./audio";
import {
	type DecodePastedPathOptions,
	decodePastedPathCandidates,
	isRecognizedClipboardTempPath,
} from "./pasted-image-path";
import { videoMimeType } from "./video";

export const MAX_PASTED_AUDIO_COUNT = 16;

export interface ResolvePastedAudioPathOptions extends DecodePastedPathOptions {
	/** Base workspace directory for relative paths. Defaults to `process.cwd()`. */
	cwd?: string;
}

export type PastedAudioPathParseResult = {
	kind: "paths";
	paths: string[];
	access: "literal" | "clipboard-temp" | "confirm";
};

export type PastedMediaKind = "audio" | "video" | "webm";

function pathApi(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
	return platform === "win32" ? path.win32 : path.posix;
}

function isUnsupportedWindowsPath(candidate: string, platform: NodeJS.Platform): boolean {
	if (platform === "win32") return candidate.startsWith("\\\\") || candidate.startsWith("//");
	// WSL's clipboard can supply Windows paths. POSIX unescaping leaves the drive prefix or one UNC backslash.
	return /^(?:[A-Za-z]:|\\|\/\/)/u.test(candidate);
}

function hasUnsupportedUrlScheme(candidate: string): boolean {
	return /^[a-z][a-z0-9+.-]*:\/\//iu.test(candidate);
}

/** The exact-path mention probe distinguishes audio-only WebM from video at submission, not on paste. */
export function isPastedWebm(filePath: string): boolean {
	return videoMimeType(filePath) === "video/webm";
}

/** Any supported video container extension, including WebM. */
export function isPastedVideo(filePath: string): boolean {
	return videoMimeType(filePath) !== undefined;
}

/** Extension-only classification; `.webm` can be either audio or video before submission probes it. */
export function pastedMediaKind(filePath: string): PastedMediaKind | undefined {
	if (isPastedWebm(filePath)) return "webm";
	if (audioMimeType(filePath) !== undefined) return "audio";
	if (videoMimeType(filePath) !== undefined) return "video";
	return undefined;
}

function isMediaPath(filePath: string): boolean {
	return pastedMediaKind(filePath) !== undefined;
}

/**
 * Audio and video candidates among absolute paths (macOS pasteboard file list), in order.
 * Purely extension-based: never touches the filesystem.
 */
export function audioFilePathsFromList(
	paths: readonly string[],
	options: { platform?: NodeJS.Platform } = {},
): string[] {
	const api = pathApi(options.platform ?? process.platform);
	return paths.filter(candidate => api.isAbsolute(candidate) && isMediaPath(candidate));
}

/**
 * Parse a complete pasted audio or video path list without filesystem access.
 *
 * Every token must decode to a media candidate, so prose or non-media path pastes
 * keep their existing literal-text behavior. A single ordinary path is text,
 * even when the active model supports media attachments.
 */
export function parsePastedAudioPaths(
	text: string,
	options: ResolvePastedAudioPathOptions = {},
): PastedAudioPathParseResult | undefined {
	const platform = options.platform ?? process.platform;
	const candidates = decodePastedPathCandidates(text, options, MAX_PASTED_AUDIO_COUNT);
	if (!candidates || candidates.length === 0) return undefined;

	const api = pathApi(platform);
	const cwd = options.cwd ?? process.cwd();
	const paths: string[] = [];
	for (const candidate of candidates) {
		if (!isMediaPath(candidate)) return undefined;
		if (hasUnsupportedUrlScheme(candidate)) return undefined;
		if (isUnsupportedWindowsPath(candidate, platform)) return undefined;
		paths.push(api.resolve(cwd, candidate));
	}
	if (paths.length > 1) return { kind: "paths", paths, access: "confirm" };
	const automatic =
		isRecognizedClipboardTempPath(paths[0], platform) && formatPastedAudioMention(paths[0], options) !== undefined;
	return { kind: "paths", paths, access: automatic ? "clipboard-temp" : "literal" };
}

const UNSAFE_MENTION_PATH_CHARACTERS =
	/[@'"`\\\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/u;
const LEADING_TRAILING_MENTION_PUNCTUATION = /^[`"'([{<]|[)\]}>.,;:!?"'`]$/u;
const WHITESPACE = /\s/u;

function needsQuotedMention(relativePath: string): boolean {
	return WHITESPACE.test(relativePath) || LEADING_TRAILING_MENTION_PUNCTUATION.test(relativePath);
}

/**
 * Convert a decoded audio or video file path into a safe `@relative` mention token.
 *
 * Only exact workspace-local media paths without mention-parsing metacharacters
 * are accepted. Everything else returns undefined so the caller can keep
 * literal text. No file is opened or read.
 */
export function formatPastedAudioMention(
	filePath: string,
	options: ResolvePastedAudioPathOptions = {},
): string | undefined {
	const platform = options.platform ?? process.platform;
	const api = pathApi(platform);
	if (!filePath || !isMediaPath(filePath)) return undefined;
	if (hasUnsupportedUrlScheme(filePath)) return undefined;
	if (isUnsupportedWindowsPath(filePath, platform)) return undefined;

	const cwd = api.resolve(options.cwd ?? process.cwd());
	const resolved = api.resolve(cwd, filePath);
	const relativePath = api.relative(cwd, resolved);
	if (
		!relativePath ||
		relativePath === ".." ||
		relativePath.startsWith(`..${api.sep}`) ||
		api.isAbsolute(relativePath)
	) {
		return undefined;
	}

	const mentionPath = api.sep === "/" ? relativePath : relativePath.split(api.sep).join("/");
	if (UNSAFE_MENTION_PATH_CHARACTERS.test(mentionPath)) return undefined;
	return needsQuotedMention(mentionPath) ? `@"${mentionPath}"` : `@${mentionPath}`;
}
