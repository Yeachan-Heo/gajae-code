import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	compareUnreleasedEdit,
	consumeFragments,
	findOrphanFragments,
	foldFragmentsIntoChangelog,
	fragmentDirectoryFor,
	listFragmentFilesInDirectory,
	locateUnreleased,
	parseFragment,
	readFragment,
	readPackageFragments,
	unreleasedBody,
} from "./changelog-fragments";
import { releasedChangelogContent } from "./release";

const repoRoot = path.join(import.meta.dir, "..");
const cliPath = path.join(import.meta.dir, "changelog-fragments.ts");
const historyGuardPath = path.join(import.meta.dir, "changelog-history-guard.ts");
const CHANGELOG = "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- An older fix.\n\n## [1.0.0] - 2026-01-01\n\n### Added\n\n- Something shipped.\n";
const tempDirs: string[] = [];

type Result = { exitCode: number; stdout: string; stderr: string };

async function tempDir(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-changelog-fragments-"));
	tempDirs.push(root);
	return root;
}

async function put(root: string, file: string, content: string): Promise<string> {
	const target = path.join(root, file);
	await fs.mkdir(path.dirname(target), { recursive: true });
	await fs.writeFile(target, content);
	return target;
}

async function run(command: readonly string[], cwd: string): Promise<Result> {
	const child = Bun.spawn([...command], {
		cwd,
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
			GIT_AUTHOR_NAME: "Fragment Test",
			GIT_AUTHOR_EMAIL: "fragment-test@example.invalid",
			GIT_COMMITTER_NAME: "Fragment Test",
			GIT_COMMITTER_EMAIL: "fragment-test@example.invalid",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

const git = (cwd: string, args: readonly string[]) => run(["git", ...args], cwd);

async function commit(root: string, message: string): Promise<void> {
	await git(root, ["add", "-A"]);
	expect((await git(root, ["commit", "-q", "-m", message])).exitCode).toBe(0);
}

async function init(root: string): Promise<void> {
	expect((await git(root, ["init", "-q", "-b", "dev"])).exitCode).toBe(0);
	await put(root, "packages/coding-agent/CHANGELOG.md", CHANGELOG);
	await commit(root, "base");
}

function note(text: string, file = "fragment.md") {
	return { path: file, sections: parseFragment(text, file) };
}

function insert(content: string, entry: string): string {
	return content.replace("### Fixed\n\n", `### Fixed\n\n${entry}\n`);
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe("fragment contract", () => {
	test("accepts sections and rejects malformed headings, prose, and empty sections", () => {
		expect(parseFragment("### Fixed\n\n- A fix.\n\n### Added\n\n- A feature.\n", "f.md")).toHaveLength(2);
		for (const source of [
			"## [Unreleased]\n\n- note\n",
			"### Fixed\n\n#### detail\n\n- note\n",
			"prose\n\n### Fixed\n\n- note\n",
			"### Fixed\n\nprose\n",
			"\n",
		]) {
			expect(() => parseFragment(source, "f.md")).toThrow();
		}
	});

	test("validates names and rejects nested fragment directories", async () => {
		const root = await tempDir();
		await put(root, "My Note.md", "### Fixed\n\n- note\n");
		await expect(readFragment(path.join(root, "My Note.md"))).rejects.toThrow(/must match/);
		await fs.mkdir(path.join(root, "changelog.d", "nested"), { recursive: true });
		await expect(listFragmentFilesInDirectory(path.join(root, "changelog.d"))).rejects.toThrow(/directly under/);
	});

	test("discovers package fragments and rejects an orphan package", async () => {
		const root = await tempDir();
		await put(root, "packages/example/CHANGELOG.md", CHANGELOG);
		const file = await put(root, "packages/example/changelog.d/1-note.md", "### Fixed\n\n- note\n");
		const fragments = await readPackageFragments(path.join(root, "packages/example/CHANGELOG.md"));
		expect(fragments).toHaveLength(1);
		expect(fragments[0]?.path).toBe(file);
		await put(root, "packages/ghost/changelog.d/1-note.md", "### Fixed\n\n- orphan\n");
		const result = await run(["bun", cliPath, "check"], root);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("which has no CHANGELOG.md");
	});
});

describe("fold and release", () => {
	test("merges sections in deterministic order without touching released history", () => {
		const folded = foldFragmentsIntoChangelog(
			"# Changelog\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n",
			[note("### Fixed\n\n- Later fix.\n"), note("### Added\n\n- New feature.\n", "2.md")],
			"packages/coding-agent/CHANGELOG.md",
		);
		expect(folded.indexOf("### Added")).toBeLessThan(folded.indexOf("### Fixed"));
		expect(folded.match(/### Fixed/g)).toHaveLength(1);
		expect(folded).toContain("- Later fix.");
		expect(folded.slice(folded.indexOf("## [1.0.0]")).includes("Later fix")).toBe(false);
		expect(unreleasedBody(folded)).toContain("Later fix");
		expect(locateUnreleased(folded)?.end).toBeGreaterThan(0);
	});

	test("fails closed without [Unreleased] and consumes only folded fragments", async () => {
		expect(() => foldFragmentsIntoChangelog("## [1.0.0]\n", [note("### Fixed\n\n- note\n")], "x/CHANGELOG.md")).toThrow(/no '## \[Unreleased\]' section/);
		const root = await tempDir();
		const first = await put(root, "changelog.d/1.md", "### Fixed\n\n- first\n");
		const second = await put(root, "changelog.d/2.md", "### Fixed\n\n- second\n");
		await consumeFragments([await readFragment(first)]);
		expect(await Bun.file(first).exists()).toBe(false);
		expect(await Bun.file(second).exists()).toBe(true);
	});

	test("release cut ships and consumes pending notes", async () => {
		const root = await tempDir();
		const changelog = await put(root, "packages/coding-agent/CHANGELOG.md", CHANGELOG);
		await put(root, "packages/coding-agent/changelog.d/5491.md", "### Fixed\n\n- Release note.\n");
		const fragments = await readPackageFragments(changelog);
		const folded = foldFragmentsIntoChangelog(await Bun.file(changelog).text(), fragments, changelog);
		const next = releasedChangelogContent(folded, "1.1.0", "2026-03-04", changelog);
		await Bun.write(changelog, next);
		await consumeFragments(fragments);
		expect(next).toContain("## [1.1.0] - 2026-03-04");
		expect(next.slice(next.indexOf("## [1.1.0]")).includes("Release note.")).toBe(true);
		expect(await listFragmentFilesInDirectory(fragmentDirectoryFor(changelog))).toEqual([]);
	});
});

describe("pull request guards", () => {
	test("detects shared edits and permits an unchanged body", () => {
		const file = "packages/coding-agent/CHANGELOG.md";
		expect(compareUnreleasedEdit(file, CHANGELOG, insert(CHANGELOG, "- direct edit"))?.message).toContain("shared");
		expect(compareUnreleasedEdit(file, CHANGELOG, CHANGELOG)).toBeUndefined();
		expect(compareUnreleasedEdit(file, CHANGELOG, CHANGELOG.replace("## [Unreleased]\n\n", ""))).toBeDefined();
	});

	test("real git proves direct insertions conflict while distinct fragments merge", async () => {
		const root = await tempDir();
		await init(root);
		await git(root, ["checkout", "-q", "-b", "pr-a"]);
		await put(root, "packages/coding-agent/CHANGELOG.md", insert(CHANGELOG, "- A"));
		await commit(root, "a");
		await git(root, ["checkout", "-q", "dev"]);
		await git(root, ["checkout", "-q", "-b", "pr-b"]);
		await put(root, "packages/coding-agent/CHANGELOG.md", insert(CHANGELOG, "- B"));
		await commit(root, "b");
		await git(root, ["checkout", "-q", "pr-a"]);
		const direct = await git(root, ["merge", "--no-edit", "pr-b"]);
		expect(direct.exitCode).not.toBe(0);
		expect((await git(root, ["diff", "--name-only", "--diff-filter=U"])).stdout.trim()).toBe("packages/coding-agent/CHANGELOG.md");
		expect((await git(root, ["merge", "--abort"])).exitCode).toBe(0);
		await git(root, ["checkout", "-q", "dev"]);
		await git(root, ["checkout", "-q", "-b", "frag-a"]);
		await put(root, "packages/coding-agent/changelog.d/a.md", "### Fixed\n\n- A\n");
		await commit(root, "fragment a");
		await git(root, ["checkout", "-q", "dev"]);
		await git(root, ["checkout", "-q", "-b", "frag-b"]);
		await put(root, "packages/coding-agent/changelog.d/b.md", "### Fixed\n\n- B\n");
		await commit(root, "fragment b");
		await git(root, ["checkout", "-q", "frag-a"]);
		expect((await git(root, ["merge", "--no-edit", "frag-b"])).exitCode).toBe(0);
		expect((await git(root, ["diff", "--name-only", "--diff-filter=U"])).stdout.trim()).toBe("");
	});
});

describe("CLI entrypoints", () => {
	test("check validates the repository and history guard rejects direct edits", async () => {
		const checked = await run(["bun", cliPath, "check"], repoRoot);
		expect(checked.exitCode).toBe(0);
		expect(checked.stderr).toBe("");
		const root = await tempDir();
		await init(root);
		const base = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();
		await git(root, ["checkout", "-q", "-b", "feature"]);
		await put(root, "packages/coding-agent/CHANGELOG.md", insert(CHANGELOG, "- direct"));
		await commit(root, "direct");
		const guarded = await run(["bun", historyGuardPath, "--base", base], root);
		expect(guarded.exitCode).toBe(1);
		expect(guarded.stderr).toContain("edits the shared");
	});

	test("history guard admits only fragment deletions a reachable release tag consumed", async () => {
		const fragment = "packages/coding-agent/changelog.d/shipped.md";
		const stray = "packages/coding-agent/changelog.d/stray.md";
		const root = await tempDir();
		await init(root);
		await put(root, fragment, "### Fixed\n\n- Shipped.\n");
		await put(root, stray, "### Fixed\n\n- Pending.\n");
		await commit(root, "notes");
		const base = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

		// The release commit folds and deletes the shipped fragment and carries the tag.
		await git(root, ["checkout", "-q", "-b", "main"]);
		await put(root, "packages/coding-agent/CHANGELOG.md", CHANGELOG.replace("## [1.0.0]", "## [1.0.1] - 2026-02-01\n\n### Fixed\n\n- Shipped.\n\n## [1.0.0]"));
		await fs.rm(path.join(root, fragment));
		await commit(root, "chore: bump version to 1.0.1");
		expect((await git(root, ["tag", "v1.0.1"])).exitCode).toBe(0);

		const backmerged = await run(["bun", historyGuardPath, "--base", base], root);
		expect(backmerged.stderr).toBe("");
		expect(backmerged.exitCode).toBe(0);

		// Absence at head is not provenance: an untagged deletion still fails.
		await fs.rm(path.join(root, stray));
		await commit(root, "drop a pending note");
		const dropped = await run(["bun", historyGuardPath, "--base", base], root);
		expect(dropped.exitCode).toBe(1);
		expect(dropped.stderr).toContain(`${stray}::is deleted by this pull request`);
		expect(dropped.stderr).not.toContain(`${fragment}::`);
	});

	test("history guard admits fragments a release consumed before its tagged version bump", async () => {
		const early = "packages/coding-agent/changelog.d/early.md";
		const late = "packages/coding-agent/changelog.d/late.md";
		const root = await tempDir();
		await init(root);
		await put(root, early, "### Fixed\n\n- Early.\n");
		await put(root, late, "### Fixed\n\n- Late.\n");
		await commit(root, "notes");
		const base = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

		// Release prep folds one fragment, then the tagged bump folds the other.
		await git(root, ["checkout", "-q", "-b", "main"]);
		await put(root, "packages/coding-agent/CHANGELOG.md", CHANGELOG.replace("## [1.0.0]", "## [1.0.1] - 2026-02-01\n\n### Fixed\n\n- Early.\n\n## [1.0.0]"));
		await fs.rm(path.join(root, early));
		await commit(root, "chore(release): normalize pending changelog sections");
		await put(root, "packages/coding-agent/CHANGELOG.md", (await fs.readFile(path.join(root, "packages/coding-agent/CHANGELOG.md"), "utf8")).replace("- Early.", "- Early.\n- Late."));
		await fs.rm(path.join(root, late));
		await commit(root, "chore: bump version to 1.0.1");
		expect((await git(root, ["tag", "v1.0.1"])).exitCode).toBe(0);

		const backmerged = await run(["bun", historyGuardPath, "--base", base], root);
		expect(backmerged.stderr).toBe("");
		expect(backmerged.exitCode).toBe(0);
	});

	test("history guard rejects deleting base fragment additions the release tag did not consume", async () => {
		const fragment = "packages/coding-agent/changelog.d/pending.md";
		const root = await tempDir();
		await init(root);
		await put(root, fragment, "### Fixed\n\n- Shipped.\n");
		await commit(root, "shipped note");
		const fork = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

		// The release folds only the older bullet and tags it.
		await git(root, ["checkout", "-q", "-b", "main"]);
		await put(root, "packages/coding-agent/CHANGELOG.md", CHANGELOG.replace("## [1.0.0]", "## [1.0.1] - 2026-02-01\n\n### Fixed\n\n- Shipped.\n\n## [1.0.0]"));
		await fs.rm(path.join(root, fragment));
		await commit(root, "chore: bump version to 1.0.1");
		await git(root, ["tag", "v1.0.1"]);

		// Dev adds a newer bullet to the same path before the backmerge.
		await git(root, ["checkout", "-q", "-b", "dev", fork]);
		await put(root, fragment, "### Fixed\n\n- Shipped.\n- Unshipped.\n");
		await commit(root, "pending note");
		const base = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

		// The backmerge drops the fragment, losing the unshipped bullet.
		await git(root, ["checkout", "-q", "-b", "backmerge"]);
		await fs.rm(path.join(root, fragment));
		await commit(root, "backmerge drops fragment");
		expect((await git(root, ["merge", "-q", "--no-ff", "-m", "merge v1.0.1", "main"])).exitCode).toBe(0);

		const dropped = await run(["bun", historyGuardPath, "--base", base], root);
		expect(dropped.exitCode).toBe(1);
		expect(dropped.stderr).toContain(`${fragment}::is deleted by this pull request`);
	});

	test("history guard rejects deleting a fragment whose bullet only matches older release history", async () => {
		const fragment = "packages/coding-agent/changelog.d/historical.md";
		const root = await tempDir();
		await init(root);
		await put(root, fragment, "### Fixed\n\n- Original.\n");
		await commit(root, "initial note");
		const fork = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

		// The release trades the fragment for a new release section; the older
		// section still contains the bullet that dev will repeat.
		await git(root, ["checkout", "-q", "-b", "main"]);
		await put(root, "packages/coding-agent/CHANGELOG.md", CHANGELOG.replace("## [1.0.0]", "## [1.0.1] - 2026-02-01\n\n### Fixed\n\n- Shipped.\n\n## [1.0.0]"));
		await fs.rm(path.join(root, fragment));
		await commit(root, "chore: bump version to 1.0.1");
		await git(root, ["tag", "v1.0.1"]);

		// Dev edits the same path after the release forked to repeat an older bullet.
		await git(root, ["checkout", "-q", "-b", "dev", fork]);
		await put(root, fragment, "### Fixed\n\n- Something shipped.\n");
		await commit(root, "pending note repeats older history");
		const base = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

		await git(root, ["checkout", "-q", "-b", "backmerge"]);
		await fs.rm(path.join(root, fragment));
		await commit(root, "backmerge drops fragment");
		expect((await git(root, ["merge", "-q", "--no-ff", "-m", "merge v1.0.1", "main"])).exitCode).toBe(0);

		const dropped = await run(["bun", historyGuardPath, "--base", base], root);
		expect(dropped.exitCode).toBe(1);
		expect(dropped.stderr).toContain(`${fragment}::is deleted by this pull request`);
	});

	test("check rejects orphan fragments outside packages/*/changelog.d", async () => {
		const root = await tempDir();
		await init(root);
		// Create an orphan fragment in crates/pi-natives/changelog.d
		const orphanPath = "crates/pi-natives/changelog.d/orphan.md";
		await put(root, orphanPath, "### Fixed\n\n- Orphan fix.\n");
		await commit(root, "orphan fragment");

		const orphans = await findOrphanFragments(root);
		expect(orphans.length).toBeGreaterThan(0);
		expect(orphans[0].file).toContain("crates/pi-natives/changelog.d/orphan.md");
		expect(orphans[0].message).toContain("orphan fragment outside packages/*/changelog.d");
	});

	test("check rejects orphan fragments in any directory outside packages/*/changelog.d", async () => {
		const root = await tempDir();
		await init(root);
		// Create orphan fragments in multiple non-package directories
		const orphanPaths = [
			"changelog.d/root-orphan.md",
			"plugins/something/changelog.d/plugin-orphan.md",
			"nested/path/changelog.d/nested-orphan.md",
		];
		for (const orphanPath of orphanPaths) {
			await put(root, orphanPath, "### Fixed\n\n- Orphan fix.\n");
		}
		await commit(root, "multiple orphan fragments");

		const orphans = await findOrphanFragments(root);
		expect(orphans.length).toBe(3);
		for (const orphan of orphans) {
			expect(orphan.message).toContain("orphan fragment outside packages/*/changelog.d");
		}
	});

	test("guard rejects committed orphan fragments outside packages/*/changelog.d", async () => {
		const root = await tempDir();
		await init(root);
		const base = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();

		// Create an orphan fragment outside packages/*/changelog.d
		await git(root, ["checkout", "-q", "-b", "feature"]);
		await put(root, "changelog.d/orphan.md", "### Fixed\n\n- Orphan fix.\n");
		await commit(root, "add orphan fragment");

		// The guard should detect this orphan
		const guarded = await run(["bun", historyGuardPath, "--base", base], root);
		expect(guarded.exitCode).toBe(1);
		expect(guarded.stderr).toContain("orphan fragment outside packages/*/changelog.d");
	});

	test("findOrphanFragments detects untracked orphan fragments", async () => {
		const root = await tempDir();
		await init(root);

		// Create untracked orphan fragments
		const orphanPaths = [
			"changelog.d/untracked-orphan.md",
			"plugins/something/changelog.d/untracked-plugin-orphan.md",
			"nested/changelog.d/untracked-nested-orphan.md",
		];
		for (const orphanPath of orphanPaths) {
			await put(root, orphanPath, "### Fixed\n\n- Untracked orphan fix.\n");
		}
		// Do NOT commit them - they should still be detected

		const orphans = await findOrphanFragments(root);
		expect(orphans.length).toBe(3);
		for (const orphan of orphans) {
			expect(orphan.message).toContain("orphan fragment outside packages/*/changelog.d");
		}
	});
});
