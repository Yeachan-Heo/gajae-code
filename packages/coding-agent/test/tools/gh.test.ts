import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import {
	buildSearchDateQualifier,
	GithubTool,
	parsePrUnifiedDiff,
	parseSearchDateBound,
} from "@gajae-code/coding-agent/tools/gh";
import * as git from "@gajae-code/coding-agent/utils/git";
import { getAgentDir, hashPath, setAgentDir, withTimeout } from "@gajae-code/utils";
import * as z from "zod/v4";
import { safeRm } from "../../../../scripts/safe-cleanup";

// Isolate every `git` invocation in this file from the developer's host
// configuration. The fixture spawns dozens of git subprocesses against tiny
// throwaway repos; any leak from `~/.gitconfig` or system config (LFS filters,
// commit signing, hook paths, credential helpers, custom default branches)
// turns "git add" / "git commit" / "git push" into prompts or hard failures
// that are unrelated to what we're testing.
//
// Set these on `process.env` so they apply to both the local `runGit` helper
// AND the impl's `git.ts::runCommand`, which spreads `process.env` into every
// spawn. `/dev/null` is the documented way to tell git "use no config from
// this scope". `GIT_TERMINAL_PROMPT=0` + `GIT_ASKPASS=true` guarantee git
// never blocks on stdin waiting for credentials or a GPG passphrase.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_TERMINAL_PROMPT = "0";
process.env.GIT_ASKPASS = "true";
// `XDG_CONFIG_HOME`, if set, lets git re-discover a global config under
// `$XDG_CONFIG_HOME/git/config` even after we pin `GIT_CONFIG_GLOBAL`. Clear
// it so the override is absolute.
delete process.env.XDG_CONFIG_HOME;

function createSession(
	cwd: string = "/tmp/test",
	settings: Settings = Settings.isolated({ "github.enabled": true }),
	artifactsDir?: string,
): ToolSession {
	let nextArtifactId = 0;
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getArtifactsDir: () => artifactsDir ?? null,
		allocateOutputArtifact: artifactsDir
			? async toolType => {
					const artifactId = String(nextArtifactId++);
					return {
						id: artifactId,
						path: path.join(artifactsDir, `${artifactId}-${toolType}.md`),
					};
				}
			: undefined,
		getSessionSpawns: () => null,
		settings,
	};
}

function runGit(cwd: string, args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (result.exitCode !== 0) {
		const stderr = new TextDecoder().decode(result.stderr).trim();
		const stdout = new TextDecoder().decode(result.stdout).trim();
		const detail = stderr || stdout || `exit code ${result.exitCode}`;
		throw new Error(`git ${args.join(" ")} failed: ${detail}`);
	}

	return new TextDecoder().decode(result.stdout).trim();
}

async function createPrFixture({ includeFork = true }: { includeFork?: boolean } = {}): Promise<{
	baseDir: string;
	repoRoot: string;
	originBare: string;
	forkBare: string;
	headRefName: string;
	headRefOid: string;
}> {
	const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-tool-"));
	const repoRoot = path.join(baseDir, "repo");
	const originBare = path.join(baseDir, "origin.git");
	const forkBare = path.join(baseDir, "fork.git");
	const headRefName = "feature/contributor-fix";

	await fs.mkdir(repoRoot, { recursive: true });
	runGit(baseDir, ["init", "--bare", originBare]);
	if (includeFork) runGit(baseDir, ["init", "--bare", forkBare]);
	runGit(baseDir, ["init", "-b", "main", repoRoot]);
	runGit(repoRoot, ["config", "user.name", "Test User"]);
	runGit(repoRoot, ["config", "user.email", "test@example.com"]);
	await fs.writeFile(path.join(repoRoot, "README.md"), "base\n");
	runGit(repoRoot, ["add", "README.md"]);
	runGit(repoRoot, ["commit", "-m", "base commit"]);
	runGit(repoRoot, ["remote", "add", "origin", originBare]);
	runGit(repoRoot, ["push", "-u", "origin", "main"]);
	if (includeFork) runGit(repoRoot, ["remote", "add", "forksrc", forkBare]);
	runGit(repoRoot, ["checkout", "-b", headRefName]);
	await fs.writeFile(path.join(repoRoot, "README.md"), "base\nfeature\n");
	runGit(repoRoot, ["add", "README.md"]);
	runGit(repoRoot, ["commit", "-m", "feature commit"]);
	const headRefOid = runGit(repoRoot, ["rev-parse", "HEAD"]);
	if (includeFork) runGit(repoRoot, ["push", "-u", "forksrc", headRefName]);
	runGit(repoRoot, ["checkout", "main"]);

	return {
		baseDir,
		repoRoot,
		originBare,
		forkBare,
		headRefName,
		headRefOid,
	};
}

type RemoteFixture = Pick<
	Awaited<ReturnType<typeof createPrFixture>>,
	"baseDir" | "repoRoot" | "originBare" | "forkBare"
>;

async function createRemoteFixture(): Promise<RemoteFixture> {
	const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-remote-tool-"));
	const repoRoot = path.join(baseDir, "repo");
	const originBare = path.join(baseDir, "origin.git");
	const forkBare = path.join(baseDir, "fork.git");

	await fs.mkdir(repoRoot, { recursive: true });
	runGit(baseDir, ["init", "--bare", originBare]);
	runGit(baseDir, ["init", "--bare", forkBare]);
	runGit(baseDir, ["init", "-b", "main", repoRoot]);
	runGit(repoRoot, ["remote", "add", "origin", originBare]);
	runGit(repoRoot, ["remote", "add", "forksrc", forkBare]);

	return { baseDir, repoRoot, originBare, forkBare };
}

/**
 * Stub `os.homedir()` AND rebuild the cached `dirs` resolver in pi-utils so
 * `getWorktreesDir()` resolves under an isolated temp home instead of the
 * user's real `~/.gjc/wt`. Returns the temp home and a cleanup hook.
 */
async function setupTempHome(): Promise<{ home: string; cleanup: () => Promise<void> }> {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-tool-home-"));
	vi.spyOn(os, "homedir").mockReturnValue(home);
	// `dirs.configRoot` is computed at constructor time from `os.homedir()`, so
	// we must rebuild the resolver after the spy is in place. `setAgentDir`
	// recreates it; we point it at the temp home's default agent dir.
	const originalAgentDir = getAgentDir();
	setAgentDir(path.join(home, ".gjc", "agent"));
	return {
		home,
		cleanup: async () => {
			setAgentDir(originalAgentDir);
			await safeRm(home, { recursive: true, force: true });
		},
	};
}

/**
 * Compute the auto-derived worktree path for a given primary repo root and
 * local branch name, mirroring the encoding used by `pr_checkout`. Resolves
 * symlinks (matches the production `fs.realpath` step) so assertions match
 * the value rendered into the tool result.
 */
async function expectedWorktreePath(home: string, primaryRoot: string, localBranch: string): Promise<string> {
	const prNumber = localBranch.replace(/^pr-/, "");
	const segment = `${prNumber}-${hashPath(primaryRoot)}`;
	return fs.realpath(path.join(home, ".gjc", "wt", segment));
}

describe("parsePrUnifiedDiff", () => {
	it("parses quoted diff headers instead of falling back to unknown paths", () => {
		const diff = [
			'diff --git "a/src/file with spaces.ts" "b/src/file with spaces.ts"',
			"index 0000000..1111111 100644",
			'--- "a/src/file with spaces.ts"',
			'+++ "b/src/file with spaces.ts"',
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");

		const parsed = parsePrUnifiedDiff(diff);

		expect(parsed.files).toHaveLength(1);
		expect(parsed.files[0]).toMatchObject({
			path: "src/file with spaces.ts",
			additions: 1,
			deletions: 1,
			changeType: "modified",
		});
		expect(parsed.files[0]?.oldPath).toBeUndefined();
	});

	it("counts hunk lines whose content starts with file-header markers", () => {
		const diff = [
			"diff --git a/src/headings.md b/src/headings.md",
			"index 0000000..1111111 100644",
			"--- a/src/headings.md",
			"+++ b/src/headings.md",
			"@@ -1 +1 @@",
			"---- removed heading marker",
			"++++ added heading marker",
		].join("\n");

		const parsed = parsePrUnifiedDiff(diff);

		expect(parsed.files[0]).toMatchObject({
			path: "src/headings.md",
			additions: 1,
			deletions: 1,
			changeType: "modified",
		});
	});

	it("decodes octal-escaped UTF-8 bytes in quoted diff headers", () => {
		const diff = [
			'diff --git "a/docs/\\355\\225\\234\\352\\270\\200.md" "b/docs/\\355\\225\\234\\352\\270\\200.md"',
			"index 0000000..1111111 100644",
			'--- "a/docs/\\355\\225\\234\\352\\270\\200.md"',
			'+++ "b/docs/\\355\\225\\234\\352\\270\\200.md"',
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");

		const parsed = parsePrUnifiedDiff(diff);

		expect(parsed.files[0]?.path).toBe("docs/\uD55C\uAE00.md");
	});

	it.each([
		["two-byte sequence", "caf\\303\\251.md", "caf\u00E9.md"],
		["four-byte sequence", "\\360\\237\\232\\200.md", "\u{1F680}.md"],
		["octal bytes beside named escapes and spaces", "na\\tme \\303\\251.md", "na\tme \u00E9.md"],
		["escaped quote and backslash", 'q\\"b\\\\.md', 'q"b\\.md'],
		["truncated multi-byte sequence kept in escaped form", "x\\303y.md", "x\\303y.md"],
	])("decodes a quoted header path with a %s", (_label, quoted, expected) => {
		const diff = [
			`diff --git "a/${quoted}" "b/${quoted}"`,
			"index 0000000..1111111 100644",
			"@@ -1 +1 @@",
			"+new",
		].join("\n");

		expect(parsePrUnifiedDiff(diff).files[0]?.path).toBe(expected);
	});

	it("decodes quoted rename lines", () => {
		const diff = [
			'diff --git "a/old \\355\\225\\234.md" "b/new \\352\\270\\200.md"',
			"similarity index 100%",
			'rename from "old \\355\\225\\234.md"',
			'rename to "new \\352\\270\\200.md"',
		].join("\n");

		const parsed = parsePrUnifiedDiff(diff);

		expect(parsed.files[0]).toMatchObject({
			changeType: "renamed",
			oldPath: "old \uD55C.md",
			path: "new \uAE00.md",
		});
	});

	it("keeps distinct invalid-UTF-8 byte sequences distinct", () => {
		const diffFor = (quoted: string) =>
			[`diff --git "a/${quoted}" "b/${quoted}"`, "index 0000000..1111111 100644", "@@ -1 +1 @@", "+new"].join("\n");

		const first = parsePrUnifiedDiff(diffFor("x\\303y.md")).files[0];
		const second = parsePrUnifiedDiff(diffFor("x\\304y.md")).files[0];

		expect(first).toMatchObject({ path: "x\\303y.md", pathEscaped: true });
		expect(second).toMatchObject({ path: "x\\304y.md", pathEscaped: true });
		expect(first?.path).not.toBe(second?.path);
		expect(first?.path).not.toContain("\uFFFD");
	});

	it.each([
		["an invalid byte", "x\\303y.md", "x\\\\303y.md"],
		["a malformed escape", "x\\qy.md", "x\\\\qy.md"],
	])("separates %s fallback from a valid literal-backslash path", (_label, invalidQuoted, validQuoted) => {
		const diffFor = (quoted: string) =>
			[`diff --git "a/${quoted}" "b/${quoted}"`, "index 0000000..1111111 100644", "@@ -1 +1 @@", "+new"].join("\n");

		const invalid = parsePrUnifiedDiff(diffFor(invalidQuoted)).files[0];
		const valid = parsePrUnifiedDiff(diffFor(validQuoted)).files[0];

		expect(invalid?.path).toBe(valid?.path);
		expect(invalid?.pathEscaped).toBe(true);
		expect(valid?.pathEscaped).toBeUndefined();
	});

	it("separates invalid and valid literal-backslash rename metadata", () => {
		const diffFor = (oldQuoted: string, newQuoted: string) =>
			[
				`diff --git "a/${oldQuoted}" "b/${newQuoted}"`,
				"similarity index 100%",
				`rename from "${oldQuoted}"`,
				`rename to "${newQuoted}"`,
			].join("\n");

		const invalid = parsePrUnifiedDiff(diffFor("old \\303.md", "new \\304.md")).files[0];
		const valid = parsePrUnifiedDiff(diffFor("old \\\\303.md", "new \\\\304.md")).files[0];

		expect(invalid).toMatchObject({
			changeType: "renamed",
			oldPath: "old \\303.md",
			oldPathEscaped: true,
			path: "new \\304.md",
			pathEscaped: true,
		});
		expect(valid).toMatchObject({ changeType: "renamed", oldPath: "old \\303.md", path: "new \\304.md" });
		expect(valid?.pathEscaped).toBeUndefined();
		expect(valid?.oldPathEscaped).toBeUndefined();
	});

	it.each([
		["two-digit octal", "x\\77y.md"],
		["octal above \\377", "x\\455y.md"],
		["unknown escape", "x\\qy.md"],
	])("keeps a %s escape in its source form", (_label, quoted) => {
		const diff = [
			`diff --git "a/${quoted}" "b/${quoted}"`,
			"index 0000000..1111111 100644",
			"@@ -1 +1 @@",
			"+new",
		].join("\n");

		expect(parsePrUnifiedDiff(diff).files[0]?.path).toBe(quoted);
	});

	it("preserves invalid-UTF-8 rename metadata in escaped form", () => {
		const diff = [
			'diff --git "a/old \\303.md" "b/new \\304.md"',
			"similarity index 100%",
			'rename from "old \\303.md"',
			'rename to "new \\304.md"',
		].join("\n");

		const parsed = parsePrUnifiedDiff(diff);

		expect(parsed.files[0]).toMatchObject({
			changeType: "renamed",
			oldPath: "old \\303.md",
			path: "new \\304.md",
		});
	});

	it("keeps unquoted rename lines verbatim", () => {
		const diff = [
			"diff --git a/old.md b/new.md",
			"similarity index 100%",
			"rename from old.md",
			"rename to new.md",
		].join("\n");

		const parsed = parsePrUnifiedDiff(diff);

		expect(parsed.files[0]).toMatchObject({ changeType: "renamed", oldPath: "old.md", path: "new.md" });
	});

	it("retains old-path identity when opposite encoding tags share the same display text", () => {
		const diff = [
			'diff --git "a/old \\303.md" "b/new \\\\303.md"',
			"similarity index 100%",
			'rename from "old \\303.md"',
			'rename to "new \\\\303.md"',
		].join("\n");

		const file = parsePrUnifiedDiff(diff).files[0];
		expect(file).toMatchObject({
			changeType: "renamed",
			path: "new \\303.md",
			oldPath: "old \\303.md",
			oldPathEscaped: true,
		});
		expect(file?.pathEscaped).toBeUndefined();
	});
});

describe("github tool", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("formats repository metadata into readable text", async () => {
		vi.spyOn(git.github, "json").mockResolvedValue({
			nameWithOwner: "cli/cli",
			description: "GitHub CLI",
			url: "https://github.com/cli/cli",
			defaultBranchRef: { name: "trunk" },
			homepageUrl: "https://cli.github.com",
			forkCount: 1234,
			isArchived: false,
			isFork: false,
			primaryLanguage: { name: "Go" },
			repositoryTopics: [{ name: "cli" }, { name: "github" }],
			stargazerCount: 4567,
			updatedAt: "2026-04-01T10:00:00Z",
			viewerPermission: "WRITE",
			visibility: "PUBLIC",
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("repo-view", { op: "repo_view", repo: "cli/cli" });
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# cli/cli");
		expect(text).toContain("GitHub CLI");
		expect(text).toContain("Default branch: trunk");
		expect(text).toContain("Stars: 4567");
		expect(text).toContain("Topics: cli, github");
	});

	it("creates a pull request via gh and renders the resulting summary", async () => {
		const textCalls: string[][] = [];
		const textSpy = vi.spyOn(git.github, "text").mockImplementation(async (_cwd, args) => {
			textCalls.push([...args]);
			return "https://github.com/owner/repo/pull/77\n";
		});
		const jsonCalls: string[][] = [];
		const jsonSpy = vi
			.spyOn(git.github, "json")
			.mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
				if (args[0] === "pr" && args[1] === "list") return [] as T;
				jsonCalls.push([...args]);
				return {
					number: 77,
					title: "Add gizmo",
					state: "OPEN",
					isDraft: true,
					baseRefName: "main",
					headRefName: "feature/gizmo",
					author: { login: "octocat" },
					createdAt: "2026-05-01T09:00:00Z",
					labels: [{ name: "enhancement" }],
					body: "Adds a gizmo.",
					url: "https://github.com/owner/repo/pull/77",
				} as T;
			});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Add gizmo",
			body: "Adds a gizmo.",
			base: "main",
			head: "feature/gizmo",
			draft: true,
			reviewer: ["reviewer1"],
			label: ["enhancement"],
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		// gh pr create invocation: must pass --repo, --title, --base, --head,
		// --draft, --reviewer, --label, and route the body through --body-file
		// (not --body, to keep multi-KB bodies clear of argv-length limits).
		expect(textSpy).toHaveBeenCalledTimes(1);
		const createArgs = textCalls[0];
		expect(createArgs.slice(0, 2)).toEqual(["pr", "create"]);
		expect(createArgs).toEqual(expect.arrayContaining(["--repo", "owner/repo"]));
		expect(createArgs).toEqual(expect.arrayContaining(["--title", "Add gizmo"]));
		expect(createArgs).toEqual(expect.arrayContaining(["--base", "main"]));
		expect(createArgs).toEqual(expect.arrayContaining(["--head", "feature/gizmo"]));
		expect(createArgs).toContain("--draft");
		expect(createArgs).toEqual(expect.arrayContaining(["--reviewer", "reviewer1"]));
		expect(createArgs).toEqual(expect.arrayContaining(["--label", "enhancement"]));
		const bodyFlagIndex = createArgs.indexOf("--body-file");
		expect(bodyFlagIndex).toBeGreaterThanOrEqual(0);
		const bodyFilePath = createArgs[bodyFlagIndex + 1];
		expect(bodyFilePath).toMatch(/gh-pr-body-/);
		expect(createArgs).not.toContain("--body");

		// Follow-up summary fetch must target the parsed PR number/repo.
		expect(jsonSpy).toHaveBeenCalledTimes(2);
		const viewArgs = jsonCalls[0];
		expect(viewArgs.slice(0, 3)).toEqual(["pr", "view", "77"]);
		expect(viewArgs).toEqual(expect.arrayContaining(["--repo", "owner/repo"]));

		// Output: PR number + summary rendered, URL surfaces, body block included.
		expect(text).toContain("# Created Pull Request #77: Add gizmo");
		expect(text).toContain("URL: https://github.com/owner/repo/pull/77");
		expect(text).toContain("Draft: true");
		expect(text).toContain("Base: main");
		expect(text).toContain("Head: feature/gizmo");
		expect(text).toContain("Labels: enhancement");
		expect(text).toContain("Adds a gizmo.");
	});

	it("returns an existing same head/base pull request instead of creating a duplicate", async () => {
		const textSpy = vi.spyOn(git.github, "text");
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			if (args[0] === "pr" && args[1] === "list") {
				return [
					{
						number: 101,
						title: "Existing fix",
						state: "OPEN",
						isDraft: false,
						baseRefName: "dev",
						headRefName: "fix/issue-102",
						url: "https://github.com/owner/repo/pull/101",
					},
				] as T;
			}
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Existing fix",
			body: "Fixes #102",
			base: "dev",
			head: "fix/issue-102",
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(textSpy).not.toHaveBeenCalled();
		expect(text).toContain("# Pull Request Already Exists #101: Existing fix");
		expect(text).toContain("URL: https://github.com/owner/repo/pull/101");
		expect(text).toContain("Base: dev");
		expect(text).toContain("Head: fix/issue-102");
	});

	it("does not create a pull request when the closing issue is already closed", async () => {
		const textSpy = vi.spyOn(git.github, "text");
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			if (args[0] === "pr" && args[1] === "list") return [] as T;
			if (args[0] === "issue" && args[1] === "view") {
				return {
					number: 98,
					title: "Already done",
					state: "CLOSED",
					stateReason: "COMPLETED",
					url: "https://github.com/owner/repo/issues/98",
				} as T;
			}
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Duplicate issue work",
			body: "Closes #98",
			base: "dev",
			head: "duplicate/issue-98",
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(textSpy).not.toHaveBeenCalled();
		expect(text).toContain("# Pull Request Not Created");
		expect(text).toContain("Issue #98 is closed.");
		expect(text).toContain("Issue: https://github.com/owner/repo/issues/98");
	});

	it("keeps an explicit pr_create base and checks duplicates against it", async () => {
		const textCalls: string[][] = [];
		vi.spyOn(git.github, "text").mockImplementation(async (_cwd, args) => {
			textCalls.push([...args]);
			return "https://github.com/owner/repo/pull/88\n";
		});
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			if (args[0] === "pr" && args[1] === "list") return [] as T;
			if (args[0] === "pr" && args[1] === "view") {
				return {
					number: 88,
					title: "Explicit base",
					state: "OPEN",
					baseRefName: "release",
					headRefName: "feature/explicit-base",
					url: "https://github.com/owner/repo/pull/88",
				} as never;
			}
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Explicit base",
			base: "release",
			head: "feature/explicit-base",
		});

		const createArgs = textCalls[0];
		expect(textCalls).toHaveLength(1);
		expect(createArgs).toEqual(expect.arrayContaining(["--base", "release"]));
	});

	it("uses explicit repo metadata when pr_create base is omitted", async () => {
		const textCalls: string[][] = [];
		const jsonCalls: string[][] = [];
		vi.spyOn(git.github, "text").mockImplementation(async (_cwd, args) => {
			textCalls.push([...args]);
			return "https://github.com/other/repo/pull/90\n";
		});
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			jsonCalls.push([...args]);
			if (args[0] === "repo" && args[1] === "view") return { defaultBranchRef: { name: "trunk" } } as T;
			if (args[0] === "pr" && args[1] === "list") return [] as T;
			if (args[0] === "pr" && args[1] === "view")
				return { number: 90, url: "https://github.com/other/repo/pull/90" } as T;
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		await tool.execute("pr-create", {
			op: "pr_create",
			repo: "other/repo",
			title: "Explicit repo default",
			head: "feature/default-base",
		});

		expect(jsonCalls[0]).toEqual(["repo", "view", "other/repo", "--json", "defaultBranchRef"]);
		expect(jsonCalls.find(args => args[0] === "pr" && args[1] === "list")).toEqual(
			expect.arrayContaining(["--repo", "other/repo", "--base", "trunk"]),
		);
		expect(textCalls[0]).toEqual(expect.arrayContaining(["--repo", "other/repo", "--base", "trunk"]));
	});

	it("uses current branch for omitted pr_create head duplicate preflight", async () => {
		const textSpy = vi.spyOn(git.github, "text");
		vi.spyOn(git.branch, "current").mockResolvedValue("feature/current");
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			if (args[0] === "pr" && args[1] === "list") {
				expect(args).toEqual(expect.arrayContaining(["--head", "feature/current"]));
				return [
					{
						number: 91,
						title: "Existing current branch",
						state: "OPEN",
						baseRefName: "dev",
						headRefName: "feature/current",
						url: "https://github.com/owner/repo/pull/91",
					},
				] as T;
			}
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Existing current branch",
			base: "dev",
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(textSpy).not.toHaveBeenCalled();
		expect(text).toContain("# Pull Request Already Exists #91: Existing current branch");
	});

	it("uses current branch for omitted pr_create head closed issue preflight", async () => {
		const textSpy = vi.spyOn(git.github, "text");
		vi.spyOn(git.branch, "current").mockResolvedValue("feature/closed-issue");
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			if (args[0] === "pr" && args[1] === "list") return [] as T;
			if (args[0] === "issue" && args[1] === "view")
				return { number: 92, state: "CLOSED", url: "https://github.com/owner/repo/issues/92" } as T;
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Closed issue",
			body: "Fixes #92",
			base: "dev",
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(textSpy).not.toHaveBeenCalled();
		expect(text).toContain("Issue #92 is closed.");
	});

	it("skips cross-repo closing refs and checks later same-repo refs", async () => {
		const textSpy = vi.spyOn(git.github, "text");
		const issueNumbers: string[] = [];
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			if (args[0] === "pr" && args[1] === "list") return [] as T;
			if (args[0] === "issue" && args[1] === "view") {
				issueNumbers.push(args[2] ?? "");
				return {
					number: Number(args[2]),
					state: "CLOSED",
					url: `https://github.com/owner/repo/issues/${args[2]}`,
				} as T;
			}
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Later same repo",
			body: "Fixes https://github.com/other/repo/issues/#1 and closes #93",
			base: "dev",
			head: "feature/later-ref",
		});

		expect(textSpy).not.toHaveBeenCalled();
		expect(issueNumbers).toEqual(["93"]);
	});

	it("checks multiple same-repo closing refs until one blocks creation", async () => {
		const textSpy = vi.spyOn(git.github, "text");
		const issueNumbers: string[] = [];
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			if (args[0] === "pr" && args[1] === "list") return [] as T;
			if (args[0] === "issue" && args[1] === "view") {
				issueNumbers.push(args[2] ?? "");
				return (
					args[2] === "95"
						? { number: 95, state: "CLOSED", url: "https://github.com/owner/repo/issues/95" }
						: { number: 94, state: "OPEN", url: "https://github.com/owner/repo/issues/94" }
				) as T;
			}
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Multiple refs",
			body: "Fixes #94 and resolves #95",
			base: "dev",
			head: "feature/multiple-refs",
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(textSpy).not.toHaveBeenCalled();
		expect(issueNumbers).toEqual(["94", "95"]);
		expect(text).toContain("Issue #95 is closed.");
	});

	it("returns an existing linked pull request for an open closing issue", async () => {
		const textSpy = vi.spyOn(git.github, "text");
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			if (args[0] === "pr" && args[1] === "list" && args.includes("--head")) return [] as T;
			if (args[0] === "issue" && args[1] === "view")
				return { number: 96, state: "OPEN", url: "https://github.com/owner/repo/issues/96" } as T;
			if (args[0] === "pr" && args[1] === "list" && args.includes("--search")) {
				return [
					{
						number: 97,
						title: "Linked issue work",
						state: "OPEN",
						baseRefName: "dev",
						headRefName: "feature/other-branch",
						url: "https://github.com/owner/repo/pull/97",
					},
				] as T;
			}
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Linked issue duplicate",
			body: "Closes #96",
			base: "dev",
			head: "feature/new-branch",
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(textSpy).not.toHaveBeenCalled();
		expect(text).toContain("# Pull Request Already Linked #97: Linked issue work");
		expect(text).toContain("URL: https://github.com/owner/repo/pull/97");
	});

	it("defaults pr_create base from repository metadata instead of hard-coding main", async () => {
		const textCalls: string[][] = [];
		vi.spyOn(git.github, "text").mockImplementation(async (_cwd, args) => {
			textCalls.push([...args]);
			if (args[0] === "repo" && args[1] === "view") return "owner/repo";
			return "https://github.com/owner/repo/pull/89\n";
		});
		vi.spyOn(git.github, "json").mockImplementation(async <T>(_cwd: string, args: string[]): Promise<T> => {
			if (args[0] === "repo" && args[1] === "view") return { defaultBranchRef: { name: "dev" } } as T;
			if (args[0] === "pr" && args[1] === "list") return [] as T;
			if (args[0] === "pr" && args[1] === "view") {
				return {
					number: 89,
					title: "Default base",
					state: "OPEN",
					baseRefName: "dev",
					headRefName: "feature/default-base",
					url: "https://github.com/owner/repo/pull/89",
				} as never;
			}
			throw new Error(`unexpected gh json args: ${args.join(" ")}`);
		});

		const tool = new GithubTool(createSession());
		await tool.execute("pr-create", {
			op: "pr_create",
			title: "Default base",
			head: "feature/default-base",
		});

		const createArgs = textCalls.find(args => args[0] === "pr" && args[1] === "create");
		expect(createArgs).toEqual(expect.arrayContaining(["--base", "dev"]));
	});

	it("rejects pr_create when neither title nor fill is supplied", async () => {
		const textSpy = vi.spyOn(git.github, "text");
		const jsonSpy = vi.spyOn(git.github, "json");
		const tool = new GithubTool(createSession());

		await expect(tool.execute("pr-create", { op: "pr_create", repo: "owner/repo" })).rejects.toThrow(
			"title is required unless fill is true",
		);
		expect(textSpy).not.toHaveBeenCalled();
		expect(jsonSpy).not.toHaveBeenCalled();
	});

	it("formats pull request search results", async () => {
		vi.spyOn(git.github, "json").mockResolvedValue({
			items: [
				{
					number: 101,
					title: "Add feature",
					state: "open",
					user: { login: "dev1" },
					repository_url: "https://api.github.com/repos/owner/repo",
					labels: [{ name: "feature" }],
					created_at: "2026-04-01T08:00:00Z",
					updated_at: "2026-04-01T09:00:00Z",
					html_url: "https://github.com/owner/repo/pull/101",
					pull_request: { merged_at: null },
				},
				{
					number: 102,
					title: "Fix regression",
					state: "closed",
					user: { login: "dev2" },
					repository_url: "https://api.github.com/repos/owner/repo",
					labels: [],
					created_at: "2026-03-31T08:00:00Z",
					updated_at: "2026-03-31T09:00:00Z",
					html_url: "https://github.com/owner/repo/pull/102",
					pull_request: { merged_at: "2026-03-31T10:00:00Z" },
				},
			],
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("search-prs", {
			op: "search_prs",
			query: "feature",
			repo: "owner/repo",
			limit: 2,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# GitHub pull requests search");
		expect(text).toContain("Query: feature");
		expect(text).toContain("Repository: owner/repo");
		expect(text).toContain("- #101 Add feature");
		expect(text).toContain("  State: open");
		expect(text).toContain("  Labels: feature");
		expect(text).toContain("- #102 Fix regression");
		// merged_at present → state surfaces as "merged" even though the API says "closed".
		expect(text).toContain("  State: merged");
	});

	it("calls /search/issues via gh api with the full query verbatim (including leading-dash terms)", async () => {
		const runGhJsonSpy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });

		const tool = new GithubTool(createSession());
		await tool.execute("search-issues", {
			op: "search_issues",
			query: "-label:bug",
			repo: "owner/repo",
			limit: 1,
		});
		await tool.execute("search-prs", {
			op: "search_prs",
			query: "-label:bug",
			repo: "owner/repo",
			limit: 1,
		});

		const issueArgs = runGhJsonSpy.mock.calls[0]?.[1];
		const prArgs = runGhJsonSpy.mock.calls[1]?.[1];

		// `gh api` carries each form field separately, so leading dashes inside `q=` are not
		// parsed as flags — replaces the historical `--` positional workaround.
		expect(issueArgs?.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/issues"]);
		expect(issueArgs).toContain("q=-label:bug repo:owner/repo is:issue");
		expect(issueArgs).toContain("per_page=1");
		expect(prArgs?.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/issues"]);
		expect(prArgs).toContain("q=-label:bug repo:owner/repo is:pr");
		expect(prArgs).toContain("per_page=1");
	});

	it("parseSearchDateBound: relative duration walks back from `now` and returns YYYY-MM-DD", () => {
		const now = new Date("2026-05-12T15:00:00Z");
		expect(parseSearchDateBound("3d", now)).toBe("2026-05-09");
		expect(parseSearchDateBound("2w", now)).toBe("2026-04-28");
		expect(parseSearchDateBound("12h", now)).toBe("2026-05-12");
		expect(parseSearchDateBound("1mo", now)).toBe("2026-04-12");
		expect(parseSearchDateBound("1y", now)).toBe("2025-05-12");
	});

	it("parseSearchDateBound: passes ISO dates through and normalizes ISO datetimes", () => {
		expect(parseSearchDateBound("2026-05-01")).toBe("2026-05-01");
		expect(parseSearchDateBound("2026-05-01T08:30:00Z")).toBe("2026-05-01T08:30:00.000Z");
	});

	it("parseSearchDateBound: rejects unparseable input", () => {
		expect(() => parseSearchDateBound("yesterday")).toThrow(/invalid date bound/);
		expect(() => parseSearchDateBound(" ")).toThrow(/must not be empty/);
	});

	it("buildSearchDateQualifier: emits >=, <=, or range depending on which bounds are set", () => {
		const now = new Date("2026-05-12T00:00:00Z");
		expect(buildSearchDateQualifier("created", "3d", undefined, now)).toBe("created:>=2026-05-09");
		expect(buildSearchDateQualifier("created", undefined, "2026-05-01", now)).toBe("created:<=2026-05-01");
		expect(buildSearchDateQualifier("committer-date", "7d", "1d", now)).toBe("committer-date:2026-05-05..2026-05-11");
		expect(buildSearchDateQualifier("created", undefined, undefined)).toBeUndefined();
	});

	it("search_issues: appends a created:>= qualifier built from `since` and tags `is:issue`", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await tool.execute("search-issues", {
			op: "search_issues",
			query: "is:open",
			repo: "owner/repo",
			since: "2026-05-01",
			limit: 5,
		});

		const args = spy.mock.calls[0]?.[1];
		expect(args).toContain("q=is:open created:>=2026-05-01 repo:owner/repo is:issue");
	});

	it("search_prs: builds a qualifier-only query when `query` is omitted and tags `is:pr`", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await tool.execute("search-prs", {
			op: "search_prs",
			repo: "owner/repo",
			since: "2026-05-01",
			until: "2026-05-09",
			dateField: "updated",
			limit: 5,
		});

		const args = spy.mock.calls[0]?.[1];
		expect(args).toContain("q=updated:2026-05-01..2026-05-09 repo:owner/repo is:pr");
	});

	it("search_prs: errors when neither `query` nor a date bound is provided", async () => {
		vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await expect(tool.execute("search-prs", { op: "search_prs", repo: "owner/repo" })).rejects.toThrow(
			/query is required/,
		);
	});

	it("search_commits: forces `committer-date` regardless of `dateField`", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await tool.execute("search-commits", {
			op: "search_commits",
			query: "refactor",
			repo: "owner/repo",
			since: "2026-05-01",
			dateField: "updated",
			limit: 5,
		});

		const args = spy.mock.calls[0]?.[1];
		expect(args?.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/commits"]);
		expect(args).toContain("q=refactor committer-date:>=2026-05-01 repo:owner/repo");
	});

	it("search_repos: maps dateField=updated to the `pushed:` qualifier", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await tool.execute("search-repos", {
			op: "search_repos",
			query: "language:rust",
			since: "2026-05-01",
			dateField: "updated",
			limit: 1,
		});

		const args = spy.mock.calls[0]?.[1];
		expect(args?.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/repositories"]);
		expect(args).toContain("q=language:rust pushed:>=2026-05-01");
	});

	it("search_code: rejects since/until since GitHub code search has no date qualifier", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await expect(tool.execute("search-code", { op: "search_code", query: "foo", since: "3d" })).rejects.toThrow(
			/search_code does not support since\/until/,
		);
		expect(spy).not.toHaveBeenCalled();
	});

	it("formats code search results with paths, repo, sha, and match fragment", async () => {
		const spy = vi.spyOn(git.github, "json").mockResolvedValue({
			items: [
				{
					path: "src/lib.ts",
					repository: { full_name: "owner/repo" },
					sha: "abcdef1234567890",
					html_url: "https://github.com/owner/repo/blob/abcdef1234567890/src/lib.ts",
					text_matches: [{ fragment: "function findThing(): void {\n  ...\n}", property: "content" }],
				},
			],
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("search-code", {
			op: "search_code",
			query: "findThing",
			repo: "owner/repo",
			limit: 1,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# GitHub code search");
		expect(text).toContain("Query: findThing");
		expect(text).toContain("Repository: owner/repo");
		expect(text).toContain("- src/lib.ts");
		expect(text).toContain("  Repo: owner/repo");
		expect(text).toContain("  Commit: abcdef123456");
		expect(text).toContain("  Match: function findThing(): void {");

		// Code search needs the text-match accept header to populate `text_matches`.
		const args = spy.mock.calls[0]?.[1] ?? [];
		const acceptIndex = args.indexOf("Accept: application/vnd.github.text-match+json");
		expect(acceptIndex).toBeGreaterThan(-1);
		expect(args[acceptIndex - 1]).toBe("-H");
		expect(args).toContain("q=findThing repo:owner/repo");
	});

	it("formats commit search results with short sha and message subject", async () => {
		vi.spyOn(git.github, "json").mockResolvedValue({
			items: [
				{
					sha: "0123456789abcdef",
					author: { login: "octocat" },
					commit: {
						message: "Fix flaky test\n\nMore detail in the body.",
						author: { name: "Mona Lisa", email: "mona@example.com", date: "2026-04-01T12:00:00Z" },
					},
					repository: { full_name: "owner/repo" },
					html_url: "https://github.com/owner/repo/commit/0123456789abcdef",
				},
			],
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("search-commits", {
			op: "search_commits",
			query: "fix flaky",
			repo: "owner/repo",
			limit: 1,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# GitHub commits search");
		expect(text).toContain("- 0123456789ab Fix flaky test");
		expect(text).not.toContain("More detail in the body.");
		expect(text).toContain("  Author: @octocat");
		expect(text).toContain("  Date: 2026-04-01T12:00:00Z");
	});

	it("formats repository search results and never injects the repo qualifier", async () => {
		const runGhJsonSpy = vi.spyOn(git.github, "json").mockResolvedValue({
			items: [
				{
					full_name: "octocat/hello-world",
					description: "First line.\nSecond line should not surface.",
					language: "TypeScript",
					stargazers_count: 42,
					forks_count: 7,
					open_issues_count: 3,
					visibility: "public",
					archived: false,
					fork: false,
					updated_at: "2026-04-01T09:00:00Z",
					html_url: "https://github.com/octocat/hello-world",
				},
			],
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("search-repos", {
			op: "search_repos",
			query: "language:typescript stars:>100",
			repo: "ignored/value",
			limit: 1,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# GitHub repositories search");
		expect(text).toContain("- octocat/hello-world");
		expect(text).toContain("  Description: First line.");
		expect(text).not.toContain("Second line should not surface.");
		expect(text).toContain("  Language: TypeScript");
		expect(text).toContain("  Stars: 42");

		const reposArgs = runGhJsonSpy.mock.calls[0]?.[1] ?? [];
		expect(reposArgs.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/repositories"]);
		// `repo:` is ignored for repository searches even when supplied — query is forwarded as-is.
		expect(reposArgs).toContain("q=language:typescript stars:>100");
		expect(reposArgs.some(arg => typeof arg === "string" && arg.includes("repo:ignored/value"))).toBe(false);
	});

	it("search_prs: defaults `repo:` to the current checkout when `repo` is omitted", async () => {
		const textSpy = vi.spyOn(git.github, "text").mockResolvedValue("acme/widgets\n");
		const jsonSpy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession("/tmp/gh-default-prs"));
		await tool.execute("search-prs", {
			op: "search_prs",
			query: "is:open",
			limit: 1,
		});

		// `gh repo view --json nameWithOwner` runs against the session cwd to fetch the
		// default scope; the resolved owner/repo gets layered onto the API query.
		expect(textSpy).toHaveBeenCalled();
		const repoViewArgs = textSpy.mock.calls[0]?.[1] ?? [];
		expect(repoViewArgs.slice(0, 2)).toEqual(["repo", "view"]);
		expect(repoViewArgs).toContain("nameWithOwner");

		const apiArgs = jsonSpy.mock.calls[0]?.[1] ?? [];
		expect(apiArgs).toContain("q=is:open repo:acme/widgets is:pr");
	});

	it("search_issues: skips the current-repo default when the query already carries a scope qualifier", async () => {
		const textSpy = vi.spyOn(git.github, "text").mockResolvedValue("acme/widgets\n");
		const jsonSpy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession("/tmp/gh-default-skip-qualifier"));
		await tool.execute("search-issues", {
			op: "search_issues",
			query: "is:open org:torvalds",
			limit: 1,
		});

		// Explicit `org:` qualifier suppresses the auto-resolved `repo:` injection.
		expect(textSpy).not.toHaveBeenCalled();
		const apiArgs = jsonSpy.mock.calls[0]?.[1] ?? [];
		expect(apiArgs).toContain("q=is:open org:torvalds is:issue");
		expect(apiArgs.some(a => typeof a === "string" && a.startsWith("q=") && a.includes("repo:acme/widgets"))).toBe(
			false,
		);
	});

	it("search_code: falls back to global search when `gh repo view` cannot resolve the current checkout", async () => {
		const textSpy = vi.spyOn(git.github, "text").mockRejectedValue(new Error("not a git repository"));
		const jsonSpy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession("/tmp/gh-default-no-remote"));
		await tool.execute("search-code", {
			op: "search_code",
			query: "findThing",
			limit: 1,
		});

		expect(textSpy).toHaveBeenCalled();
		const apiArgs = jsonSpy.mock.calls[0]?.[1] ?? [];
		// No `repo:` should be injected — resolution failed, so the search proceeds globally.
		expect(apiArgs).toContain("q=findThing");
		expect(apiArgs.some(a => typeof a === "string" && a.startsWith("q=") && a.includes("repo:"))).toBe(false);
	});

	it("search_commits: honors an explicit `repo` override over the current-checkout default", async () => {
		const textSpy = vi.spyOn(git.github, "text").mockResolvedValue("acme/widgets\n");
		const jsonSpy = vi.spyOn(git.github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession("/tmp/gh-default-explicit-override"));
		await tool.execute("search-commits", {
			op: "search_commits",
			query: "fix",
			repo: "other/project",
			limit: 1,
		});

		// Explicit `repo` short-circuits resolution — no `gh repo view` invocation.
		expect(textSpy).not.toHaveBeenCalled();
		const apiArgs = jsonSpy.mock.calls[0]?.[1] ?? [];
		expect(apiArgs).toContain("q=fix repo:other/project");
	});

	it("checks out a pull request into a worktree and configures contributor push metadata", async () => {
		const fixture = await createPrFixture();
		const tempHome = await setupTempHome();
		try {
			vi.spyOn(git.github, "json")
				.mockResolvedValueOnce({
					number: 123,
					title: "Contributor fix",
					url: "https://github.com/base/repo/pull/123",
					baseRefName: "main",
					headRefName: fixture.headRefName,
					headRefOid: fixture.headRefOid,
					headRepository: { nameWithOwner: "contrib/repo" },
					headRepositoryOwner: { login: "contrib" },
					isCrossRepository: true,
					maintainerCanModify: true,
				})
				.mockResolvedValueOnce({
					nameWithOwner: "contrib/repo",
					sshUrl: fixture.forkBare,
					url: fixture.forkBare,
				});

			const tool = new GithubTool(createSession(fixture.repoRoot));
			const result = await tool.execute("pr-checkout", { op: "pr_checkout", pr: "123" });
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const primaryRoot = (await git.repo.primaryRoot(fixture.repoRoot)) ?? fixture.repoRoot;
			const worktreePath = await expectedWorktreePath(tempHome.home, primaryRoot, "pr-123");

			expect(text).toContain("Checked Out Pull Request #123");
			expect(text).toContain(`Worktree: ${worktreePath}`);
			expect(runGit(fixture.repoRoot, ["config", "--get", "branch.pr-123.pushRemote"])).toBe("forksrc");
			expect(runGit(fixture.repoRoot, ["config", "--get", "branch.pr-123.merge"])).toBe(
				`refs/heads/${fixture.headRefName}`,
			);
			expect(runGit(fixture.repoRoot, ["worktree", "list", "--porcelain"])).toContain(`worktree ${worktreePath}`);
			expect(runGit(worktreePath, ["branch", "--show-current"])).toBe("pr-123");
		} finally {
			await tempHome.cleanup();
			await safeRm(fixture.baseDir, { recursive: true, force: true });
		}
	});

	describe("git remote add", () => {
		let fixture: RemoteFixture;

		beforeAll(async () => {
			fixture = await createRemoteFixture();
		});

		afterAll(async () => {
			await safeRm(fixture.baseDir, { recursive: true, force: true });
		});

		it("treats git.remote.add as a no-op when the remote already exists with the same URL", async () => {
			await git.remote.add(fixture.repoRoot, "forksrc", fixture.forkBare);
			expect(runGit(fixture.repoRoot, ["remote", "get-url", "forksrc"])).toBe(fixture.forkBare);
		});

		it("rejects git.remote.add when the remote already exists with a different URL", async () => {
			await expect(git.remote.add(fixture.repoRoot, "forksrc", fixture.originBare)).rejects.toThrow(
				/already exists with URL/,
			);
			// Existing URL is preserved — we never overwrote it.
			expect(runGit(fixture.repoRoot, ["remote", "get-url", "forksrc"])).toBe(fixture.forkBare);
		});
	});

	it("serializes concurrent git mutations through withRepoLock so callers don't race git's internal locks", async () => {
		const fixture = await createPrFixture();
		try {
			// Without serialization, concurrent `git config` invocations against the
			// same `.git/config` produce "could not lock config file" failures (the
			// lock is O_EXCL with no waiter). Wrapping each write in `withRepoLock`
			// makes the queue per-repo so all writes succeed.
			const writeCount = 8;
			const writes = Array.from({ length: writeCount }, (_, idx) =>
				git.withRepoLock(fixture.repoRoot, () =>
					git.config.set(fixture.repoRoot, `branch.race-test.key${idx}`, `value-${idx}`),
				),
			);
			await Promise.all(writes);
			for (let idx = 0; idx < writeCount; idx += 1) {
				expect(runGit(fixture.repoRoot, ["config", "--get", `branch.race-test.key${idx}`])).toBe(`value-${idx}`);
			}
		} finally {
			await safeRm(fixture.baseDir, { recursive: true, force: true });
		}
	});

	it("checks out multiple pull requests in a single call when pr is an array", async () => {
		const fixture = await createPrFixture({ includeFork: false });
		const tempHome = await setupTempHome();
		try {
			// PR #100 reuses the fixture's contributor branch; push it to origin so
			// the non-cross-repo path (which fetches from origin) finds it.
			runGit(fixture.repoRoot, ["push", "origin", `${fixture.headRefName}:${fixture.headRefName}`]);

			// Add a second feature branch on origin so PR #200 has somewhere to come
			// from. Branch names differ to avoid worktree collisions.
			runGit(fixture.repoRoot, ["checkout", "-b", "feature/another", "main"]);
			await Bun.write(path.join(fixture.repoRoot, "OTHER.md"), "other\n");
			runGit(fixture.repoRoot, ["add", "OTHER.md"]);
			runGit(fixture.repoRoot, ["commit", "-m", "another"]);
			const otherOid = runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
			runGit(fixture.repoRoot, ["push", "-u", "origin", "feature/another"]);
			runGit(fixture.repoRoot, ["checkout", "main"]);

			vi.spyOn(git.github, "json")
				.mockResolvedValueOnce({
					number: 100,
					title: "Same-repo PR 100",
					url: "https://github.com/owner/repo/pull/100",
					baseRefName: "main",
					headRefName: fixture.headRefName,
					headRefOid: fixture.headRefOid,
					isCrossRepository: false,
					maintainerCanModify: true,
				})
				.mockResolvedValueOnce({
					number: 200,
					title: "Same-repo PR 200",
					url: "https://github.com/owner/repo/pull/200",
					baseRefName: "main",
					headRefName: "feature/another",
					headRefOid: otherOid,
					isCrossRepository: false,
					maintainerCanModify: true,
				});

			const tool = new GithubTool(createSession(fixture.repoRoot));
			const result = await tool.execute("pr-checkout", { op: "pr_checkout", pr: ["100", "200"] });
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const primaryRoot = (await git.repo.primaryRoot(fixture.repoRoot)) ?? fixture.repoRoot;
			const wt100 = await expectedWorktreePath(tempHome.home, primaryRoot, "pr-100");
			const wt200 = await expectedWorktreePath(tempHome.home, primaryRoot, "pr-200");

			expect(text).toContain("# 2 Pull Request Worktrees");
			expect(text).toContain("Checked Out Pull Request #100");
			expect(text).toContain("Checked Out Pull Request #200");
			expect(text).toContain(`Worktree: ${wt100}`);
			expect(text).toContain(`Worktree: ${wt200}`);
			expect(runGit(wt100, ["branch", "--show-current"])).toBe("pr-100");
			expect(runGit(wt200, ["branch", "--show-current"])).toBe("pr-200");
			expect(runGit(fixture.repoRoot, ["config", "--get", "branch.pr-100.gjcPrUrl"])).toBe(
				"https://github.com/owner/repo/pull/100",
			);
			expect(runGit(fixture.repoRoot, ["config", "--get", "branch.pr-200.gjcPrUrl"])).toBe(
				"https://github.com/owner/repo/pull/200",
			);

			const summaries = result.details?.checkouts;
			expect(summaries?.length).toBe(2);
			expect(summaries?.map(s => s.prNumber)).toEqual([100, 200]);
			expect(summaries?.every(s => s.reused === false)).toBe(true);
		} finally {
			await tempHome.cleanup();
			await safeRm(fixture.baseDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("rejects PR pushes from branches without checkout metadata", async () => {
		const fixture = await createPrFixture();
		try {
			const originMainBefore = runGit(fixture.baseDir, [
				"--git-dir",
				fixture.originBare,
				"rev-parse",
				"refs/heads/main",
			]);
			runGit(fixture.repoRoot, ["checkout", "-b", "manual-branch", "origin/main"]);
			await Bun.write(path.join(fixture.repoRoot, "README.md"), "base\nmanual\n");
			runGit(fixture.repoRoot, ["add", "README.md"]);
			runGit(fixture.repoRoot, ["commit", "-m", "manual branch commit"]);

			const tool = new GithubTool(createSession(fixture.repoRoot));

			await expect(tool.execute("pr-push", { op: "pr_push" })).rejects.toThrow(
				"branch manual-branch has no PR push metadata; check it out via op: pr_checkout first",
			);
			expect(runGit(fixture.baseDir, ["--git-dir", fixture.originBare, "rev-parse", "refs/heads/main"])).toBe(
				originMainBefore,
			);
		} finally {
			await safeRm(fixture.baseDir, { recursive: true, force: true });
		}
	});

	it("pushes PR branches using legacy checkout metadata from pre-rebrand branches", async () => {
		const fixture = await createPrFixture();
		try {
			runGit(fixture.repoRoot, ["branch", "pr-123", fixture.headRefOid]);
			runGit(fixture.repoRoot, ["config", "branch.pr-123.remote", "forksrc"]);
			runGit(fixture.repoRoot, ["config", "branch.pr-123.pushRemote", "forksrc"]);
			runGit(fixture.repoRoot, ["config", "branch.pr-123.merge", `refs/heads/${fixture.headRefName}`]);
			runGit(fixture.repoRoot, ["config", "branch.pr-123.ompPrHeadRef", fixture.headRefName]);
			runGit(fixture.repoRoot, ["config", "branch.pr-123.ompPrUrl", "https://github.com/base/repo/pull/123"]);
			runGit(fixture.repoRoot, ["config", "branch.pr-123.ompPrIsCrossRepository", "true"]);
			runGit(fixture.repoRoot, ["config", "branch.pr-123.ompPrMaintainerCanModify", "true"]);
			const pushSpy = vi.spyOn(git, "push").mockResolvedValue(undefined);

			const tool = new GithubTool(createSession(fixture.repoRoot));
			const result = await tool.execute("pr-push", { op: "pr_push", branch: "pr-123" });
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";

			expect(text).toContain("# Pushed Pull Request Branch");
			expect(text).toContain("PR: https://github.com/base/repo/pull/123");
			expect(pushSpy).toHaveBeenCalledWith(
				fixture.repoRoot,
				expect.objectContaining({
					remote: "forksrc",
					refspec: `refs/heads/pr-123:refs/heads/${fixture.headRefName}`,
				}),
			);
		} finally {
			await safeRm(fixture.baseDir, { recursive: true, force: true });
		}
	});

	it("exposes a flat op-based schema without legacy run_watch parameters", () => {
		const tool = new GithubTool(createSession());
		const wire = z.toJSONSchema(tool.parameters, { target: "draft-2020-12" }) as Record<string, unknown>;
		const properties = wire.properties as Record<string, unknown>;
		expect(properties.op).toBeDefined();
		expect(properties.interval).toBeUndefined();
		expect(properties.grace).toBeUndefined();
	});

	it("tails failed job logs inline and saves the full failed-job logs as an artifact", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-run-watch-artifacts-"));
		vi.spyOn(git.github, "json")
			.mockResolvedValueOnce({
				id: 77,
				name: "CI",
				display_title: "PR checks",
				status: "completed",
				conclusion: "failure",
				head_branch: "feature/bugfix",
				created_at: "2026-04-01T08:00:00Z",
				updated_at: "2026-04-01T08:06:00Z",
				html_url: "https://github.com/owner/repo/actions/runs/77",
			})
			.mockResolvedValueOnce({
				total_count: 2,
				jobs: [
					{
						id: 201,
						name: "build",
						status: "completed",
						conclusion: "success",
						started_at: "2026-04-01T08:00:00Z",
						completed_at: "2026-04-01T08:02:00Z",
						html_url: "https://github.com/owner/repo/actions/runs/77/job/201",
					},
					{
						id: 202,
						name: "test",
						status: "completed",
						conclusion: "failure",
						started_at: "2026-04-01T08:00:00Z",
						completed_at: "2026-04-01T08:06:00Z",
						html_url: "https://github.com/owner/repo/actions/runs/77/job/202",
					},
				],
			});
		vi.spyOn(git.github, "run").mockResolvedValue({
			exitCode: 0,
			stdout: "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta",
			stderr: "",
		});

		try {
			const tool = new GithubTool(
				createSession("/tmp/test", Settings.isolated({ "github.enabled": true }), artifactsDir),
			);
			const result = await tool.execute("run-watch", {
				op: "run_watch",
				run: "https://github.com/owner/repo/actions/runs/77",
				tail: 3,
			});
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";

			expect(text).toContain("# GitHub Actions Run #77");
			expect(text).toContain("Repository: owner/repo");
			expect(text).toContain("### test [failure]");
			expect(text).toContain("delta");
			expect(text).toContain("epsilon");
			expect(text).toContain("zeta");
			expect(text).not.toContain("alpha");
			expect(text).toContain("Run failed.");
			expect(text).toContain("Full failed-job logs: artifact://0");
			expect(result.details?.artifactId).toBe("0");
			expect(result.details?.watch?.mode).toBe("run");
			expect(result.details?.watch?.state).toBe("completed");
			expect(result.details?.watch?.failedLogs?.[0]?.jobName).toBe("test");
			expect(result.details?.watch?.failedLogs?.[0]?.tail).toContain("zeta");

			const artifactText = await Bun.file(path.join(artifactsDir, "0-github.md")).text();
			expect(artifactText).toContain("# GitHub Actions Run #77");
			expect(artifactText).toContain("Full log:");
			expect(artifactText).toContain("alpha");
			expect(artifactText).toContain("beta");
			expect(artifactText).toContain("gamma");
			expect(artifactText).toContain("delta");
			expect(artifactText).toContain("epsilon");
			expect(artifactText).toContain("zeta");
		} finally {
			await safeRm(artifactsDir, { recursive: true, force: true });
		}
	});

	it.each([
		"logs",
		"allocation",
		"publication",
	] as const)("rejects a deferred run_watch artifact when the session owner changes during %s", async phase => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-run-watch-owner-"));
		const artifactPath = path.join(artifactsDir, "0-github.md");
		let sessionId = "owner-a";
		let identityGeneration = 0;
		let allocations = 0;
		let paused = false;
		const publicationBoundary = Promise.withResolvers<void>();
		const releasePublication = Promise.withResolvers<void>();
		if (phase === "publication") {
			const originalLstat = fs.lstat.bind(fs);
			vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
				if (!paused && String(args[0]) === artifactPath) {
					paused = true;
					publicationBoundary.resolve();
					await releasePublication.promise;
				}
				return originalLstat(...args);
			}) as typeof fs.lstat);
		}

		vi.spyOn(git.github, "json")
			.mockResolvedValueOnce({
				id: 77,
				name: "CI",
				display_title: "PR checks",
				status: "completed",
				conclusion: "failure",
				head_branch: "feature/bugfix",
				created_at: "2026-04-01T08:00:00Z",
				updated_at: "2026-04-01T08:06:00Z",
				html_url: "https://github.com/owner/repo/actions/runs/77",
			})
			.mockResolvedValueOnce({
				total_count: 1,
				jobs: [
					{
						id: 202,
						name: "test",
						status: "completed",
						conclusion: "failure",
						started_at: "2026-04-01T08:00:00Z",
						completed_at: "2026-04-01T08:06:00Z",
						html_url: "https://github.com/owner/repo/actions/runs/77/job/202",
					},
				],
			});
		vi.spyOn(git.github, "run").mockImplementation(async () => {
			if (phase === "logs") {
				sessionId = "owner-b";
				identityGeneration += 1;
			}
			return { exitCode: 0, stdout: "alpha\nbeta\nzeta", stderr: "" };
		});

		const baseSession = createSession("/tmp/test", Settings.isolated({ "github.enabled": true }), artifactsDir);
		const session: ToolSession = {
			...baseSession,
			getSessionId: () => sessionId,
			getSessionIdentityGeneration: () => identityGeneration,
			allocateOutputArtifact: async toolType => {
				allocations += 1;
				const allocated = await baseSession.allocateOutputArtifact?.(toolType);
				if (phase === "allocation") {
					sessionId = "owner-b";
					identityGeneration += 1;
				}
				return allocated ?? {};
			},
		};

		try {
			const pending = new GithubTool(session).execute("run-watch-owner", {
				op: "run_watch",
				run: "https://github.com/owner/repo/actions/runs/77",
				tail: 3,
			});
			if (phase === "publication") {
				await publicationBoundary.promise;
				identityGeneration += 1;
				releasePublication.resolve();
			}
			await expect(pending).rejects.toThrow("Tool session owner changed");
			expect(paused).toBe(phase === "publication");
			expect(allocations).toBe(phase === "logs" ? 0 : 1);
			if (phase === "publication") {
				await expect(fs.lstat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" });
			}
			expect(await fs.readdir(artifactsDir)).toEqual([]);
		} finally {
			await safeRm(artifactsDir, { recursive: true, force: true });
		}
	});

	function stubRunWatchFailure(): void {
		vi.spyOn(git.github, "json")
			.mockResolvedValueOnce({
				id: 77,
				name: "CI",
				display_title: "PR checks",
				status: "completed",
				conclusion: "failure",
				head_branch: "feature/bugfix",
				created_at: "2026-04-01T08:00:00Z",
				updated_at: "2026-04-01T08:06:00Z",
				html_url: "https://github.com/owner/repo/actions/runs/77",
			})
			.mockResolvedValueOnce({
				total_count: 1,
				jobs: [
					{
						id: 202,
						name: "test",
						status: "completed",
						conclusion: "failure",
						started_at: "2026-04-01T08:00:00Z",
						completed_at: "2026-04-01T08:06:00Z",
						html_url: "https://github.com/owner/repo/actions/runs/77/job/202",
					},
				],
			});
		vi.spyOn(git.github, "run").mockResolvedValue({
			exitCode: 0,
			stdout: "alpha\nbeta\ngamma\nzeta",
			stderr: "",
		});
	}

	it("bounds a run_watch artifact save that never settles", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-run-watch-stall-"));
		stubRunWatchFailure();
		const stalled = Promise.withResolvers<{ id?: string; path?: string }>();
		const allocateOutputArtifact = vi.fn(() => stalled.promise);
		const session = {
			...createSession("/tmp/test", Settings.isolated({ "github.enabled": true }), artifactsDir),
			allocateOutputArtifact,
		} as ToolSession;
		const run = new GithubTool(session).execute("run-watch-stall", {
			op: "run_watch",
			run: "https://github.com/owner/repo/actions/runs/77",
			tail: 3,
		});
		try {
			const begin = Date.now();
			const result = await withTimeout(run, 3_000, "run_watch artifact save blocked");
			expect(Date.now() - begin).toBeGreaterThanOrEqual(900);
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			expect(text).toContain(
				"Artifact storage failed: save timed out after 1000ms; no artifact reference is available",
			);
			expect(text).not.toContain("artifact://");
			expect(result.details?.artifactId).toBeUndefined();
			expect(result.details?.meta?.truncation?.artifactFailureDiagnostic).toBe(
				"save timed out after 1000ms; no artifact reference is available",
			);
		} finally {
			stalled.resolve({ id: "late", path: path.join(artifactsDir, "0-github.md") });
			await run.catch(() => undefined);
			await Bun.sleep(1);
			await safeRm(artifactsDir, { recursive: true, force: true });
		}
	});

	it("reports a failed run_watch artifact save without private details", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-run-watch-fail-"));
		stubRunWatchFailure();
		const allocateOutputArtifact = vi.fn(async () => {
			throw new Error("/private/session artifact://bogus");
		});
		const session = {
			...createSession("/tmp/test", Settings.isolated({ "github.enabled": true }), artifactsDir),
			allocateOutputArtifact,
		} as ToolSession;
		try {
			const result = await new GithubTool(session).execute("run-watch-fail", {
				op: "run_watch",
				run: "https://github.com/owner/repo/actions/runs/77",
				tail: 3,
			});
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			expect(text).toContain("Artifact storage failed: no artifact reference is available");
			expect(text).toContain("Full failed-job logs omitted from inline output: 1 line (6B) across 1 job.");
			expect(text).not.toContain("artifact://");
			expect(text).not.toContain("/private/session");
			expect(JSON.stringify(result)).not.toContain("/private/session");
			expect(result.details?.artifactId).toBeUndefined();
			expect(await fs.readdir(artifactsDir)).toEqual([]);
		} finally {
			await safeRm(artifactsDir, { recursive: true, force: true });
		}
	});

	it("omits the omission detail when the requested tail already contains the full failed-job logs", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-run-watch-full-tail-"));
		stubRunWatchFailure();
		const allocateOutputArtifact = vi.fn(async () => {
			throw new Error("/private/session artifact://bogus");
		});
		const session = {
			...createSession("/tmp/test", Settings.isolated({ "github.enabled": true }), artifactsDir),
			allocateOutputArtifact,
		} as ToolSession;
		try {
			const result = await new GithubTool(session).execute("run-watch-full-tail", {
				op: "run_watch",
				run: "https://github.com/owner/repo/actions/runs/77",
				tail: 5,
			});
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			expect(text).toContain("Artifact storage failed: no artifact reference is available");
			expect(text).not.toContain("Full failed-job logs omitted");
			expect(text).not.toContain("artifact://");
		} finally {
			await safeRm(artifactsDir, { recursive: true, force: true });
		}
	});

	it("does not link a run_watch artifact that finishes late after the session was switched", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-run-watch-late-"));
		stubRunWatchFailure();
		const artifactPath = path.join(artifactsDir, "0-github.md");
		let sessionId = "owner-a";
		let identityGeneration = 0;
		const stalled = Promise.withResolvers<{ id?: string; path?: string }>();
		const allocateOutputArtifact = vi.fn(() => stalled.promise);
		const session = {
			...createSession("/tmp/test", Settings.isolated({ "github.enabled": true }), artifactsDir),
			getSessionId: () => sessionId,
			getSessionIdentityGeneration: () => identityGeneration,
			allocateOutputArtifact,
		} as ToolSession;
		const run = new GithubTool(session).execute("run-watch-late", {
			op: "run_watch",
			run: "https://github.com/owner/repo/actions/runs/77",
			tail: 3,
		});
		try {
			const result = await withTimeout(run, 3_000, "run_watch late artifact save blocked");
			const snapshot = JSON.stringify(result);
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			expect(result.details?.meta?.truncation?.artifactFailureDiagnostic).toBe(
				"save timed out after 1000ms; no artifact reference is available",
			);

			sessionId = "owner-b";
			identityGeneration += 1;
			stalled.resolve({ id: "0", path: artifactPath });
			await Bun.sleep(1);
			expect(JSON.stringify(result)).toBe(snapshot);
			expect(JSON.stringify(result)).not.toContain("artifact://");
			await expect(fs.lstat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await fs.readdir(artifactsDir)).toEqual([]);
		} finally {
			stalled.resolve({ id: "0", path: artifactPath });
			await run.catch(() => undefined);
			await Bun.sleep(1);
			await safeRm(artifactsDir, { recursive: true, force: true });
		}
	});
});
