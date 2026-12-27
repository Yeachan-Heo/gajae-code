import { isEnoent, logger } from "@gajae-code/utils";
import changelogFilePath from "../../CHANGELOG.md" with { type: "file" };

export interface ChangelogEntry {
	major: number;
	minor: number;
	patch: number;
	content: string;
}

/**
 * Parse changelog entries from a CHANGELOG.md text body.
 * Scans for ## lines and collects content until next ## or EOF.
 * Pure and synchronous so it can be reused by the embedded display path.
 */
export function parseChangelogContent(content: string): ChangelogEntry[] {
	const lines = content.split("\n");
	const entries: ChangelogEntry[] = [];

	let currentLines: string[] = [];
	let currentVersion: { major: number; minor: number; patch: number } | null = null;

	for (const line of lines) {
		// Check if this is a version header (## [x.y.z] ...)
		if (line.startsWith("## ")) {
			// Save previous entry if exists
			if (currentVersion && currentLines.length > 0) {
				entries.push({
					...currentVersion,
					content: currentLines.join("\n").trim(),
				});
			}

			// Try to parse version from this line
			const versionMatch = line.match(/##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/);
			if (versionMatch) {
				currentVersion = {
					major: Number.parseInt(versionMatch[1], 10),
					minor: Number.parseInt(versionMatch[2], 10),
					patch: Number.parseInt(versionMatch[3], 10),
				};
				currentLines = [line];
			} else {
				// Reset if we can't parse version
				currentVersion = null;
				currentLines = [];
			}
		} else if (currentVersion) {
			// Collect lines for current version
			currentLines.push(line);
		}
	}

	// Save last entry
	if (currentVersion && currentLines.length > 0) {
		entries.push({
			...currentVersion,
			content: currentLines.join("\n").trim(),
		});
	}

	return entries;
}

/**
 * Parse changelog entries from a CHANGELOG.md file on disk.
 * Returns [] on ENOENT; logs and returns [] on other read/parse errors.
 */
export async function parseChangelog(changelogPath: string): Promise<ChangelogEntry[]> {
	try {
		const content = await Bun.file(changelogPath).text();
		return parseChangelogContent(content);
	} catch (error) {
		if (isEnoent(error)) {
			return [];
		}
		logger.error(`Warning: Could not parse changelog: ${error}`);
		return [];
	}
}

/**
 * Return changelog entries from the CHANGELOG.md that shipped with this binary.
 *
 * The file path is embedded at build time via `with { type: "file" }`, so the
 * displayed changelog is deterministic across compiled binaries, source-tree
 * dev runs, and `GJC_PACKAGE_DIR` / `PI_PACKAGE_DIR` overrides (which scope to
 * optional package assets like docs/examples and do not influence the
 * binary-identity changelog). The file is read lazily through Bun.file() on
 * first request, after startup, so the 1.4 MB changelog is not parsed eagerly.
 *
 * Parsed once per process and cached: the embedded file is immutable, and the
 * parse runs on the interactive startup path plus every /changelog invocation.
 */
let displayChangelogEntriesCache: Promise<ChangelogEntry[]> | undefined;

async function readEmbeddedChangelogText(): Promise<string> {
	const resource = changelogFilePath as unknown;
	if (typeof resource !== "string") return "";
	try {
		return await Bun.file(resource).text();
	} catch (error) {
		if (isEnoent(error)) return "";
		throw error;
	}
}

async function loadDisplayChangelogEntries(): Promise<ChangelogEntry[]> {
	return parseChangelogContent(await readEmbeddedChangelogText());
}

export function getDisplayChangelogEntries(): Promise<ChangelogEntry[]> {
	displayChangelogEntriesCache ??= loadDisplayChangelogEntries();
	return displayChangelogEntriesCache;
}

export function getInstalledVersionChangelogEntry(
	entries: readonly ChangelogEntry[],
	installedVersion: string,
): ChangelogEntry | undefined {
	const [major = 0, minor = 0, patch = 0] = installedVersion.split(".").map(Number);
	return entries.find(entry => entry.major === major && entry.minor === minor && entry.patch === patch) ?? entries[0];
}

/**
 * Compare versions. Returns: -1 if v1 < v2, 0 if v1 === v2, 1 if v1 > v2
 */
export function compareVersions(v1: ChangelogEntry, v2: ChangelogEntry): number {
	if (v1.major !== v2.major) return v1.major - v2.major;
	if (v1.minor !== v2.minor) return v1.minor - v2.minor;
	return v1.patch - v2.patch;
}

/**
 * Get entries newer than lastVersion
 */
export function getNewEntries(entries: ChangelogEntry[], lastVersion: string): ChangelogEntry[] {
	// Parse lastVersion
	const parts = lastVersion.split(".").map(Number);
	const last: ChangelogEntry = {
		major: parts[0] || 0,
		minor: parts[1] || 0,
		patch: parts[2] || 0,
		content: "",
	};

	return entries.filter(entry => compareVersions(entry, last) > 0);
}

// Re-export getChangelogPath from paths.ts for convenience
export { getChangelogPath } from "../config";
