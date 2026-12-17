#!/usr/bin/env bun

/** Per-change release-note fragments, folded by scripts/release.ts. */

import { $ } from "bun";
import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const FRAGMENT_DIRECTORY = "changelog.d";
export const SECTION_ORDER = [
	"Added",
	"Changed",
	"Deprecated",
	"Removed",
	"Fixed",
	"Security",
	"Breaking Changes",
	"Documentation",
	"Performance",
	"Tests",
] as const;

const FRAGMENT_NAME = /^[a-z0-9][a-z0-9._-]*\.md$/;
const GUARDED_CHANGELOG = /^packages\/[^/]+\/CHANGELOG\.md$/;
const FRAGMENT_PATH = /^packages\/[^/]+\/changelog\.d\/[^/]+$/;
const UNRELEASED_HEADING = /^##\s+\[Unreleased\]\s*$/u;
const VERSION_HEADING = /^##\s+/u;
const SECTION_HEADING = /^###\s+(.+?)\s*$/u;
const ANY_HEADING = /^#+\s/u;
const BULLET = /^\s*-\s+\S/u;

export interface ChangelogSection {
	heading: string;
	lines: string[];
}

export interface ChangelogFragment {
	path: string;
	sections: ChangelogSection[];
}

export interface ChangelogError {
	file: string;
	message: string;
}

export class ChangelogFragmentError extends Error {
	readonly file: string;

	constructor(file: string, message: string) {
		super(`${file}: ${message}`);
		this.name = "ChangelogFragmentError";
		this.file = file;
	}
}

function sectionKey(heading: string): string {
	return heading.trim().toLowerCase();
}

function sectionRank(heading: string): number {
	const index = SECTION_ORDER.findIndex(value => value.toLowerCase() === sectionKey(heading));
	return index === -1 ? SECTION_ORDER.length : index;
}

function trimBlankLines(lines: readonly string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && (lines[start] ?? "").trim() === "") start += 1;
	while (end > start && (lines[end - 1] ?? "").trim() === "") end -= 1;
	return lines.slice(start, end).map(line => line.replace(/[ \t]+$/u, ""));
}

/** Parse the deliberately narrow fragment format. */
export function parseFragment(content: string, file: string): ChangelogSection[] {
	const sections: ChangelogSection[] = [];
	let current: ChangelogSection | undefined;

	for (const [index, line] of content.split(/\r?\n/u).entries()) {
		if (ANY_HEADING.test(line)) {
			const heading = SECTION_HEADING.exec(line)?.[1]?.trim();
			if (!heading) {
				throw new ChangelogFragmentError(
					file,
					`line ${index + 1} is not a fragment section heading; use only '### <Section>' headings`,
				);
			}
			current = { heading, lines: [] };
			sections.push(current);
			continue;
		}
		if (current) {
			current.lines.push(line);
			continue;
		}
		if (line.trim() !== "") {
			throw new ChangelogFragmentError(
				file,
				`line ${index + 1} appears before any section heading; a fragment must open with '### <Section>'`,
			);
		}
	}

	if (sections.length === 0) {
		throw new ChangelogFragmentError(file, "fragment declares no '### <Section>' heading");
	}
	for (const section of sections) {
		if (!section.lines.some(line => BULLET.test(line))) {
			throw new ChangelogFragmentError(file, `section '### ${section.heading}' has no '- ' bullet entry`);
		}
	}
	return sections;
}

export async function readFragment(file: string): Promise<ChangelogFragment> {
	const name = path.basename(file);
	if (!FRAGMENT_NAME.test(name)) {
		throw new ChangelogFragmentError(
			file,
			`fragment file name ${JSON.stringify(name)} must match ${FRAGMENT_NAME.source} (lowercase, no spaces, ends in .md)`,
		);
	}
	return { path: file, sections: parseFragment(await Bun.file(file).text(), file) };
}

function isMissingPath(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** Fragments are direct children and are sorted for deterministic releases. */
export async function listFragmentFilesInDirectory(directory: string): Promise<string[]> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(directory, { withFileTypes: true });
	} catch (error) {
		if (isMissingPath(error)) return [];
		throw error;
	}
	const files: string[] = [];
	for (const entry of entries) {
		const candidate = path.join(directory, entry.name);
		if (entry.isDirectory()) {
			throw new ChangelogFragmentError(candidate, `fragments must be files directly under ${directory}/`);
		}
		files.push(candidate);
	}
	return files.sort();
}

export function fragmentDirectoryFor(changelog: string): string {
	return path.join(path.dirname(changelog), FRAGMENT_DIRECTORY);
}

export async function readPackageFragments(changelog: string): Promise<ChangelogFragment[]> {
	const fragments: ChangelogFragment[] = [];
	for (const file of await listFragmentFilesInDirectory(fragmentDirectoryFor(changelog))) {
		fragments.push(await readFragment(file));
	}
	return fragments;
}

export async function consumeFragments(fragments: readonly ChangelogFragment[]): Promise<void> {
	for (const fragment of fragments) await Bun.file(fragment.path).delete();
}

function toRepoPath(file: string): string {
	return file.split(path.sep).join("/");
}

interface PackageFragments {
	changelog: string;
	directory: string;
	fragments: ChangelogFragment[];
}

function asChangelogError(error: unknown, fallbackFile: string): ChangelogError {
	if (error instanceof ChangelogFragmentError) return { file: error.file, message: error.message };
	return { file: fallbackFile, message: error instanceof Error ? error.message : String(error) };
}

/** Discover every package fragment and reject orphan or malformed notes. */
export async function collectPackageFragments(
	root = ".",
): Promise<{ packages: PackageFragments[]; errors: ChangelogError[] }> {
	const packages: PackageFragments[] = [];
	const errors: ChangelogError[] = [];
	const packagesRoot = path.join(root, "packages");
	let entries: Dirent[];
	try {
		entries = await fs.readdir(packagesRoot, { withFileTypes: true });
	} catch (error) {
		if (isMissingPath(error)) return { packages, errors };
		throw error;
	}

	for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
		if (!entry.isDirectory()) continue;
		const packageDir = path.join(packagesRoot, entry.name);
		const directory = path.join(packageDir, FRAGMENT_DIRECTORY);
		let files: string[];
		try {
			files = await listFragmentFilesInDirectory(directory);
		} catch (error) {
			errors.push(asChangelogError(error, toRepoPath(directory)));
			continue;
		}
		if (files.length === 0) continue;

		const changelog = path.join(packageDir, "CHANGELOG.md");
		if (!(await Bun.file(changelog).exists())) {
			errors.push({
				file: toRepoPath(directory),
				message:
					`holds fragments for ${toRepoPath(packageDir)}, which has no CHANGELOG.md, so they would never be folded into a changelog. ` +
					"Add the package changelog or file the note against a package that has one.",
			});
			continue;
		}

		const fragments: ChangelogFragment[] = [];
		for (const file of files) {
			try {
				fragments.push(await readFragment(file));
			} catch (error) {
				errors.push(asChangelogError(error, file));
			}
		}
		packages.push({ changelog, directory, fragments });
	}
	return { packages, errors };
}

interface UnreleasedRegion {
	heading: number;
	end: number;
}

export function locateUnreleased(content: string): UnreleasedRegion | undefined {
	const lines = content.split("\n");
	for (let heading = 0; heading < lines.length; heading += 1) {
		if (!UNRELEASED_HEADING.test(lines[heading] ?? "")) continue;
		let end = lines.length;
		for (let next = heading + 1; next < lines.length; next += 1) {
			if (VERSION_HEADING.test(lines[next] ?? "")) {
				end = next;
				break;
			}
		}
		return { heading, end };
	}
	return undefined;
}

export function unreleasedBody(content: string): string | undefined {
	const region = locateUnreleased(content);
	return region ? content.split("\n").slice(region.heading + 1, region.end).join("\n") : undefined;
}

function splitSections(body: string): { preamble: string[]; sections: ChangelogSection[] } {
	const preamble: string[] = [];
	const sections: ChangelogSection[] = [];
	let current: ChangelogSection | undefined;
	for (const line of body.split("\n")) {
		const heading = SECTION_HEADING.exec(line)?.[1]?.trim();
		if (heading !== undefined) {
			current = { heading, lines: [] };
			sections.push(current);
		} else if (current) {
			current.lines.push(line);
		} else {
			preamble.push(line);
		}
	}
	return { preamble, sections };
}

function renderBodyLines(preamble: readonly string[], sections: readonly ChangelogSection[]): string[] {
	const blocks: string[] = [];
	const head = trimBlankLines(preamble);
	if (head.length > 0) blocks.push(head.join("\n"));
	for (const section of sections) {
		const entries = trimBlankLines(section.lines);
		blocks.push(entries.length === 0 ? `### ${section.heading}` : `### ${section.heading}\n\n${entries.join("\n")}`);
	}
	return blocks.length === 0 ? [""] : ["", ...blocks.join("\n\n").split("\n"), ""];
}

export function mergeUnreleasedBody(
	body: string,
	fragments: readonly ChangelogFragment[],
): { preamble: string[]; sections: ChangelogSection[] } {
	const { preamble, sections } = splitSections(body);
	const byHeading = new Map<string, ChangelogSection>();
	for (const section of sections) byHeading.set(sectionKey(section.heading), section);
	const introduced: ChangelogSection[] = [];
	for (const fragment of fragments) {
		for (const section of fragment.sections) {
			const key = sectionKey(section.heading);
			const existing = byHeading.get(key);
			if (existing) {
				existing.lines = [...trimBlankLines(existing.lines), "", ...trimBlankLines(section.lines)];
			} else {
				const created = { heading: section.heading, lines: [...section.lines] };
				byHeading.set(key, created);
				introduced.push(created);
			}
		}
	}
	introduced.sort((left, right) => sectionRank(left.heading) - sectionRank(right.heading));
	return { preamble, sections: [...sections, ...introduced] };
}

export function foldFragmentsIntoChangelog(
	content: string,
	fragments: readonly ChangelogFragment[],
	file: string,
): string {
	if (fragments.length === 0) return content;
	const region = locateUnreleased(content);
	if (!region) {
		throw new ChangelogFragmentError(
			file,
			`has pending fragments under ${fragmentDirectoryFor(file)}/ but no '## [Unreleased]' section to fold them into`,
		);
	}
	const lines = content.split("\n");
	const body = lines.slice(region.heading + 1, region.end).join("\n");
	const merged = mergeUnreleasedBody(body, fragments);
	return [...lines.slice(0, region.heading + 1), ...renderBodyLines(merged.preamble, merged.sections), ...lines.slice(region.end)].join("\n");
}

function fragmentHint(file: string, baseRef: string): string {
	return (
		`Put the note in ${fragmentDirectoryFor(file)}/<slug>.md as a '### <Section>' heading with '- ' bullet entries, ` +
		`and restore the shared section with: git checkout ${baseRef} -- ${file}`
	);
}

/** Return a violation when a PR changes the shared unreleased body. */
export function compareUnreleasedEdit(
	file: string,
	baseText: string | undefined,
	headText: string | undefined,
	baseRef = "origin/dev",
): ChangelogError | undefined {
	if (baseText === undefined) return undefined;
	const before = unreleasedBody(baseText);
	if (before === undefined) return undefined;
	const after = headText === undefined ? undefined : unreleasedBody(headText);
	if (after === undefined) {
		return {
			file,
			message:
				`removes the '## [Unreleased]' section. Only the release flow consumes it (scripts/release.ts); a pull request never deletes it. ` +
				fragmentHint(file, baseRef),
		};
	}
	if (trimBlankLines(before.split("\n")).join("\n") === trimBlankLines(after.split("\n")).join("\n")) return undefined;
	return {
		file,
		message:
			`edits the shared '## [Unreleased]' section directly. Those are the exact lines every other in-flight PR also edits, which is what makes this PR dirty after any other merge and invalidates its exact-head approval (issue #5491). ` +
			fragmentHint(file, baseRef),
	};
}

function isGuardedChangelog(file: string): boolean {
	return GUARDED_CHANGELOG.test(file);
}

function isFragmentPath(file: string): boolean {
	return FRAGMENT_PATH.test(file);
}

async function gitShow(revision: string, file: string): Promise<string | undefined> {
	const result = await $`git show ${`${revision}:${file}`}`.quiet().nothrow();
	return result.exitCode === 0 ? result.text() : undefined;
}

async function gitDiffPaths(base: string, head: string, filter?: string): Promise<string[]> {
	const result = filter === undefined
		? await $`git diff --name-only ${base} ${head}`.quiet().nothrow()
		: await $`git diff --name-only --diff-filter=${filter} ${base} ${head}`.quiet().nothrow();
	if (result.exitCode !== 0) throw new Error(`git diff ${base}..${head} failed: ${result.stderr.toString().trim()}`);
	return result.text().split("\n").map(line => line.trim()).filter(Boolean);
}

async function resolveBase(explicit: string | undefined): Promise<string> {
	if (explicit) return explicit;
	const fromEnv = process.env.GITHUB_BASE_SHA?.trim();
	if (fromEnv) return fromEnv;
	const result = await $`git merge-base HEAD origin/dev`.quiet().nothrow();
	if (result.exitCode !== 0) throw new Error("no base: pass --base <sha>, set GITHUB_BASE_SHA, or fetch origin/dev");
	return result.text().trim();
}

function readFlag(argv: readonly string[], name: string): string | undefined {
	const prefix = `--${name}=`;
	const inline = argv.find(argument => argument.startsWith(prefix));
	if (inline !== undefined) return inline.slice(prefix.length);
	const index = argv.indexOf(`--${name}`);
	return index >= 0 ? argv[index + 1] : undefined;
}

function report(errors: readonly ChangelogError[]): void {
	for (const error of errors) console.error(`::error file=${error.file}::${error.message}`);
}

/**
 * Scan the repository for orphan changelog fragments outside packages/PKG/changelog.d.
 * Fragments must live in packages/PKG/changelog.d to be discovered and folded by the release script.
 */
export async function findOrphanFragments(root = "."): Promise<ChangelogError[]> {
	const errors: ChangelogError[] = [];
	const validFragmentPattern = /^packages\/[^\/]+\/changelog\.d\//;
	const orphanFragmentPattern = /(\/|^)changelog\.d\//;

	const foundFiles = new Set<string>();

	// First try to scan using git to get both tracked and untracked files
	const gitResult = await $`git -C ${root} ls-files -o -c --exclude-standard`.quiet().nothrow();
	if (gitResult.exitCode === 0) {
		// Parse git output: tracked and untracked files, excluding gitignored
		const gitFiles = gitResult
			.text()
			.trim()
			.split("\n")
			.filter(f => f.length > 0 && f.includes("changelog.d/"));

		for (const file of gitFiles) {
			foundFiles.add(file);
		}
	}

	// Also scan the filesystem for changelog.d directories (to catch orphans in all locations)
	// This covers root, packages, plugins, nested paths, and crates
	try {
		// Use a simple find-like scan for all changelog.d directories
		const scanDirectory = async (dir: string, relativePath: string): Promise<void> => {
			try {
				const entries = await fs.readdir(dir, { withFileTypes: true });
				for (const entry of entries) {
					if (entry.name.startsWith(".")) continue; // Skip hidden files and .git, .gitignore, etc.
					if (entry.name === "node_modules") continue; // Skip node_modules
					const fullPath = path.join(dir, entry.name);
					const relPath = relativePath ? path.join(relativePath, entry.name).split(path.sep).join("/") : entry.name;

					if (entry.isDirectory()) {
						if (entry.name === FRAGMENT_DIRECTORY) {
							// Found a changelog.d directory
							try {
								const files = await listFragmentFilesInDirectory(fullPath);
								for (const file of files) {
									// Make the path relative to root
									const relativizedPath = path.relative(root, file).split(path.sep).join("/");
									foundFiles.add(relativizedPath);
								}
							} catch (error) {
								if (!isMissingPath(error)) {
									errors.push(asChangelogError(error, relPath));
								}
							}
						} else {
							// Recurse into subdirectories
							await scanDirectory(fullPath, relPath);
						}
					}
				}
			} catch (error) {
				if (!isMissingPath(error)) {
					throw error;
				}
			}
		};

		await scanDirectory(root, "");
	} catch (error) {
		// If scanning fails, it's not a fatal error unless git also failed
		if (gitResult.exitCode !== 0) {
			throw error;
		}
	}

	// Check all found changelog.d files and report orphans
	for (const file of foundFiles) {
		// Skip valid fragments under packages/*/changelog.d/
		if (validFragmentPattern.test(file)) continue;

		// Check if it's a fragment (file under any changelog.d directory)
		if (orphanFragmentPattern.test(file)) {
			errors.push({
				file,
				message:
					`orphan fragment outside packages/*/changelog.d/; ` +
					`move it to packages/PKG/changelog.d/ where its changelog lives. ` +
					`Fragments are folded only from packages/*/changelog.d/ during release.`,
			});
		}
	}

	return errors;
}

export async function runCheck(): Promise<number> {
	const { packages, errors } = await collectPackageFragments();
	const orphanErrors = await findOrphanFragments();
	errors.push(...orphanErrors);

	if (errors.length === 0) {
		for (const entry of packages) {
			try {
				foldFragmentsIntoChangelog(await Bun.file(entry.changelog).text(), entry.fragments, entry.changelog);
			} catch (error) {
				errors.push(asChangelogError(error, entry.changelog));
			}
		}
	}
	if (errors.length > 0) {
		report(errors);
		return 1;
	}
	const count = packages.reduce((total, entry) => total + entry.fragments.length, 0);
	console.log(`changelog-fragments: ${count} fragment(s) across ${packages.length} package(s) validated`);
	return 0;
}

export async function collectPullRequestFragmentViolations(
	base: string,
	head: string,
	baseRef: string,
): Promise<ChangelogError[]> {
	const errors: ChangelogError[] = [];
	for (const file of (await gitDiffPaths(base, head)).filter(isGuardedChangelog)) {
		const [before, after] = await Promise.all([gitShow(base, file), gitShow(head, file)]);
		const violation = compareUnreleasedEdit(file, before, after, baseRef);
		if (violation) errors.push(violation);
	}
	const consumed = await releaseConsumedFragments(base, head);
	for (const file of (await gitDiffPaths(base, head, "D")).filter(isFragmentPath)) {
		if (consumed.has(file)) continue;
		errors.push({ file, message: "is deleted by this pull request. Only the release flow folds and consumes fragments (scripts/release.ts); deleting one here drops an unreleased note without shipping it." });
	}
	const collected = await collectPackageFragments();
	errors.push(...collected.errors);
	for (const entry of collected.packages) {
		try {
			foldFragmentsIntoChangelog(await Bun.file(entry.changelog).text(), entry.fragments, entry.changelog);
		} catch (error) {
			errors.push(asChangelogError(error, entry.changelog));
		}
	}
	// Check for orphan fragments outside packages/*/changelog.d/
	const orphanErrors = await findOrphanFragments();
	errors.push(...orphanErrors);
	return errors;
}

const STABLE_RELEASE_TAG = /^v\d+\.\d+\.\d+$/;

/**
 * Fragments consumed by a release that this range brings in, keyed by path.
 *
 * Release provenance is the stable `vX.Y.Z` tag that `scripts/release.ts` places on
 * its version-bump commit, and that commit is where the fragments are folded and
 * deleted. A release backmerge merges a tag that is reachable from `head` but not from
 * `base`, so the deletions that tagged commit made are legitimate in this range. Any
 * other deletion, including one that is merely absent at `head`, has no release
 * provenance and stays a violation.
 */
function fragmentChangelogPath(file: string): string | undefined {
	const match = /^packages\/([^/]+)\/changelog\.d\/[^/]+$/.exec(file);
	return match ? `packages/${match[1]}/CHANGELOG.md` : undefined;
}

function taggedReleaseSection(changelogText: string, tag: string): string[] | undefined {
	const version = tag.replace(/^v/u, "");
	const lines = changelogText.split(/\r?\n/u);
	const start = lines.findIndex(line => {
		const match = /^##\s+\[([^\]]+)\]/u.exec(line.trim());
		return match?.[1] === version;
	});
	if (start === -1) return undefined;
	let end = start + 1;
	while (end < lines.length && !VERSION_HEADING.test(lines[end] ?? "")) end += 1;
	return lines.slice(start + 1, end);
}

async function fragmentShippedInTag(base: string, tag: string, file: string): Promise<boolean> {
	const changelog = fragmentChangelogPath(file);
	if (!changelog) return false;
	const [fragment, changelogText] = await Promise.all([gitShow(base, file), gitShow(tag, changelog)]);
	if (fragment === undefined || changelogText === undefined) return false;
	// Only the release's own version section proves this tag shipped an entry;
	// a matching bullet in older retained history does not.
	const section = taggedReleaseSection(changelogText, tag);
	if (!section) return false;
	const shipped = new Set(section.map(line => line.trim()));
	const lines = fragment
		.split(/\r?\n/u)
		.map(line => line.trim())
		.filter(line => line.length > 0 && !ANY_HEADING.test(line));
	return lines.length > 0 && lines.every(line => shipped.has(line));
}

async function releaseConsumedFragments(base: string, head: string): Promise<Set<string>> {
	const listed = await $`git tag --list ${"v*"} --merged ${head} --no-merged ${base}`.quiet().nothrow();
	if (listed.exitCode !== 0) throw new Error(`git tag --merged ${head} failed: ${listed.stderr.toString().trim()}`);
	const consumed = new Set<string>();
	const tags = listed.text().split("\n").map(line => line.trim()).filter(tag => STABLE_RELEASE_TAG.test(tag));
	for (const tag of tags) {
		// The release flow may fold fragments in commits before the tagged version bump
		// (e.g. "normalize pending changelog sections"), so count every deletion the
		// release line made since it forked from the PR base, not just the tag commit's.
		const forked = await $`git merge-base ${tag} ${base}`.quiet().nothrow();
		if (forked.exitCode !== 0) throw new Error(`git merge-base ${tag} ${base} failed: ${forked.stderr.toString().trim()}`);
		for (const file of await gitDiffPaths(forked.text().trim(), tag, "D")) {
			// The tag deleted this path, but a backmerge can also delete newer dev-side
			// bullets added to the same path after the release forked. Only exempt the
			// deletion when every base-side entry is present in the tagged changelog.
			if (isFragmentPath(file) && (await fragmentShippedInTag(base, tag, file))) consumed.add(file);
		}
	}
	return consumed;
}

export async function runGuard(baseFlag: string | undefined, headFlag: string | undefined): Promise<number> {
	const base = await resolveBase(baseFlag);
	const head = headFlag ?? "HEAD";
	const errors = await collectPullRequestFragmentViolations(base, head, process.env.GITHUB_BASE_REF ?? "origin/dev");
	if (errors.length > 0) {
		report(errors);
		return 1;
	}
	const { packages } = await collectPackageFragments();
	const count = packages.reduce((total, entry) => total + entry.fragments.length, 0);
	console.log(`changelog-fragments: no direct [Unreleased] edits, ${count} fragment(s) valid (${base.slice(0, 12)}..${head})`);
	return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
	const [first] = argv;
	const command = first !== undefined && !first.startsWith("-") ? first : "check";
	const rest = command === first ? argv.slice(1) : argv;
	if (command === "check") return runCheck();
	if (command === "guard") return runGuard(readFlag(rest, "base"), readFlag(rest, "head"));
	throw new Error(`unknown command ${JSON.stringify(command)}; expected 'check' or 'guard'`);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
