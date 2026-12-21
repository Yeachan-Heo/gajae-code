/**
 * Session filesystem scope (`gjc --confine`).
 *
 * A confined session records `filesystemScope: "cwd"` in its transcript
 * header. Every reader of that field goes through these helpers, so the
 * persisted spelling is decided in one place.
 */
import { resolveEquivalentPath } from "@gajae-code/utils";

/** The only persisted scope value; an ordinary session omits the field. */
export type FilesystemScope = "cwd";

/** Anything that may carry the persisted field: a header, a listing entry, or parsed JSON. */
interface ScopeCarrier {
	filesystemScope?: unknown;
}

/** True when a header or session listing records a `--confine` session. */
export function isConfinedScope(carrier: ScopeCarrier | undefined): boolean {
	return carrier?.filesystemScope === "cwd";
}

/** Normalize an untrusted header field to the persisted scope, dropping anything else. */
export function parseFilesystemScope(value: unknown): FilesystemScope | undefined {
	return value === "cwd" ? "cwd" : undefined;
}

/** Confined file access needs descriptor-pinned Unix file operations, which Windows lacks. */
export function isConfinementSupported(platform: NodeJS.Platform = process.platform): boolean {
	return platform !== "win32";
}

export const CONFINEMENT_UNSUPPORTED_ERROR =
	"Filesystem confinement is not supported on Windows: confined file access needs descriptor-pinned Unix file operations.";

/**
 * Refuse a confined session where confinement cannot run, before anything is persisted
 * for it: every confined file operation would fail there, and a transcript written
 * confined could then only be resumed confined.
 */
export function assertConfinementSupported(platform: NodeJS.Platform = process.platform): void {
	if (!isConfinementSupported(platform)) throw new Error(CONFINEMENT_UNSUPPORTED_ERROR);
}

/** Keep only sessions whose confinement matches the launch that is resuming. */
export function sessionMatchesConfinement(session: ScopeCarrier, confined: boolean): boolean {
	return isConfinedScope(session) === confined;
}

/**
 * A path a transcript header recorded, for a message printed to the terminal: the header is
 * not trusted, so control, format, and line-separator characters (an escape sequence, say)
 * are shown as `\u{…}` escapes instead of reaching the terminal. Compare the raw value.
 */
export function printableRecordedPath(value: string): string {
	return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

/**
 * True when a confined listing or header records `root` as the directory it is confined to.
 * An unknown cwd (empty, or not read in full) records no root and matches none.
 */
export function recordsConfinedRoot(session: { readonly cwd: string | undefined }, root: string): boolean {
	return (
		session.cwd !== undefined &&
		session.cwd.length > 0 &&
		resolveEquivalentPath(session.cwd) === resolveEquivalentPath(root)
	);
}

/**
 * Refusal for opening a transcript whose recorded scope or root does not match the
 * confined launch root `expectedRoot`, or `undefined` when it matches.
 */
export function confinedTranscriptRootRefusal(
	recorded: { readonly confined: boolean; readonly cwd: string | undefined },
	expectedRoot: string,
): string | undefined {
	if (!recorded.confined) return "Cannot open an unconfined transcript as a confined session.";
	if (recordsConfinedRoot(recorded, expectedRoot)) return undefined;
	return `--confine refused: the session is confined to ${recorded.cwd === undefined ? "an unknown root" : printableRecordedPath(recorded.cwd)}, not to this directory (${printableRecordedPath(expectedRoot)}). A confined session resumes only in its own root: run gjc --confine there.`;
}
