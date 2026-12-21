/**
 * Net workspace patch recovery for a print-mode run that ends in failure.
 *
 * A benchmark harness that reads `git diff` after the process exits can observe an
 * empty patch when the run made edits but terminated on exhausted HTTP 429 retries.
 * Capturing the run's net changes before session teardown makes that work
 * recoverable without another model call.
 *
 * Contract:
 *   - Only THIS run's net changes relative to its own starting state are captured:
 *     pre-existing tracked modifications and untracked files are part of the
 *     baseline and never appear in the patch.
 *   - The patch is produced with read-only `git diff` / `git diff --no-index`
 *     invocations. The baseline tree is built in a private temporary index, so the
 *     repository's index and working tree are never mutated.
 *   - Collection failure is reported distinctly from an empty diff so it can never
 *     masquerade as "the run made no edits" or mask the terminal provider failure.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";

const GIT_NULL_PATH = process.platform === "win32" ? "NUL" : "/dev/null";
const DIFF_FLAGS = [
	"--no-color",
	"--no-ext-diff",
	"--no-textconv",
	"--no-renames",
	"--src-prefix=a/",
	"--dst-prefix=b/",
] as const;
const NO_INDEX_FLAGS = [...DIFF_FLAGS, "--no-index", "--binary"] as const;

export interface RecoverablePatchBaseline {
	/** Repository root when available; else the original workspace path. */
	workspace: string;
	/** Tree object whose contents are the run's starting state. */
	baselineRef: string | null;
	/** Untracked paths present at baseline, with their content sha256. */
	untracked: Map<string, string>;
	/** Temp mirror of baseline untracked contents, used to diff later edits to them. */
	mirrorDir: string | null;
	/** Set when the workspace itself is not a git work tree. */
	unavailableReason?: string;
	/** Set when a git work tree exists but its baseline could not be captured. */
	captureError?: string;
}

export type RecoverablePatchResult =
	| { status: "patch"; patch: string; files: string[]; bytes: number; sha256: string }
	| { status: "empty" }
	| { status: "collection-failed"; error: string }
	| { status: "unavailable"; reason: string };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function git(workspace: string, args: string[], env?: Record<string, string>): string {
	return execFileSync("git", args, {
		env: env ? { ...projectSafeSpawnEnv(), ...env } : projectSafeSpawnEnv(),
		cwd: workspace,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		maxBuffer: 64 * 1024 * 1024,
	});
}

function sha256(input: string | Buffer): string {
	return createHash("sha256").update(input).digest("hex");
}

function splitNulPaths(output: string): string[] {
	return output.split("\0").filter(Boolean);
}

function resolveRepoRoot(workspace: string): string | null {
	try {
		const inside = git(workspace, ["rev-parse", "--is-inside-work-tree"]).trim();
		if (inside !== "true") return null;
		const root = git(workspace, ["rev-parse", "--show-toplevel"]).trim();
		return root.length > 0 ? path.resolve(root) : null;
	} catch {
		return null;
	}
}

function captureBaselineTree(repoRoot: string): string {
	const tempDir = mkdtempSync(path.join(os.tmpdir(), "gjc-recoverable-index-"));
	const tempIndex = path.join(tempDir, "index");
	const env = { GIT_INDEX_FILE: tempIndex };
	try {
		const indexPath = path.resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-path", "index"]).trim());
		if (existsSync(indexPath)) copyFileSync(indexPath, tempIndex);
		if (!existsSync(tempIndex)) {
			try {
				git(repoRoot, ["read-tree", "HEAD"], env);
			} catch {
				git(repoRoot, ["read-tree", "--empty"], env);
			}
		}
		// Stage the starting working-tree state of tracked paths into the private
		// index. This preserves pre-existing edits in the baseline without touching
		// the user's real index, and leaves untracked paths to the mirror below.
		git(repoRoot, ["add", "-u", "--", "."], env);
		const tree = git(repoRoot, ["write-tree"], env).trim();
		if (!tree) throw new Error("git write-tree returned no baseline tree");
		return tree;
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

/**
 * Snapshot the run's starting state. Returns `unavailable` outside a git worktree.
 * Writes no repository index or working-tree state; the baseline tree is created
 * through a private temporary index and dangling tree objects only.
 */
export function captureRecoverablePatchBaseline(workspace: string): RecoverablePatchBaseline {
	const repoRoot = resolveRepoRoot(workspace);
	if (repoRoot === null) {
		return { workspace, baselineRef: null, untracked: new Map(), mirrorDir: null };
	}

	let baselineRef: string | null = null;
	let captureError: string | undefined;
	try {
		baselineRef = captureBaselineTree(repoRoot);
	} catch (error) {
		captureError = errorMessage(error);
	}

	const untracked = new Map<string, string>();
	let mirrorDir: string | null = null;
	if (captureError === undefined) {
		try {
			const output = git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z", "--full-name"]);
			for (const rel of splitNulPaths(output)) {
				try {
					const contents = readFileSync(path.join(repoRoot, rel));
					if (mirrorDir === null) mirrorDir = mkdtempSync(path.join(os.tmpdir(), "gjc-recoverable-baseline-"));
					const mirrorPath = path.join(mirrorDir, rel);
					mkdirSync(path.dirname(mirrorPath), { recursive: true });
					writeFileSync(mirrorPath, contents);
					untracked.set(rel, sha256(contents));
				} catch (error) {
					captureError = `could not snapshot untracked file ${rel}: ${errorMessage(error)}`;
					break;
				}
			}
		} catch (error) {
			captureError = errorMessage(error);
		}
	}

	if (captureError !== undefined && mirrorDir !== null) {
		try {
			rmSync(mirrorDir, { recursive: true, force: true });
		} catch {
			// The capture already failed; a leftover temp mirror changes no outcome.
		}
		mirrorDir = null;
	}

	return {
		workspace: repoRoot,
		baselineRef,
		untracked,
		mirrorDir,
		...(captureError === undefined ? {} : { captureError }),
	};
}

export function disposeRecoverablePatchBaseline(baseline: RecoverablePatchBaseline | null): void {
	if (!baseline?.mirrorDir) return;
	try {
		rmSync(baseline.mirrorDir, { recursive: true, force: true });
	} catch {
		// A leftover temp mirror never changes the caller-visible patch.
	}
}

function noIndexDiff(workspace: string, oldPath: string, newPath: string): string {
	try {
		return git(workspace, ["diff", ...NO_INDEX_FLAGS, "--", oldPath, newPath]);
	} catch (error) {
		// `git diff --no-index` exits 1 when the files differ; the diff is on stdout.
		const failure = error as { status?: unknown; stdout?: unknown };
		if (failure.status === 1 && typeof failure.stdout === "string") return failure.stdout;
		throw error;
	}
}

type UntrackedDiffKind = "new" | "deleted" | "modified";

/**
 * Normalize a no-index diff's path headers to repository-root coordinates without
 * touching hunk content (content lines can themselves begin with `--- ` / `+++ `).
 */
function normalizeNoIndexDiff(diff: string, rel: string, kind: UntrackedDiffKind): string {
	if (diff.length === 0) return "";
	const lines = diff.split("\n");
	let inHeader = true;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!inHeader) continue;
		if (line.startsWith("@@ ") || line === "GIT binary patch" || line.startsWith("Binary files ")) {
			inHeader = false;
			continue;
		}
		if (line.startsWith("diff --git ")) {
			lines[i] = `diff --git a/${rel} b/${rel}`;
		} else if (line.startsWith("--- ")) {
			lines[i] = kind === "new" ? "--- /dev/null" : `--- a/${rel}`;
		} else if (line.startsWith("+++ ")) {
			lines[i] = kind === "deleted" ? "+++ /dev/null" : `+++ b/${rel}`;
		}
	}
	return lines.join("\n");
}

function baselineMirrorPath(baseline: RecoverablePatchBaseline, rel: string): string {
	if (baseline.mirrorDir === null) throw new Error(`baseline mirror is unavailable for ${rel}`);
	const mirrorPath = path.join(baseline.mirrorDir, rel);
	if (!existsSync(mirrorPath)) throw new Error(`baseline mirror is missing for ${rel}`);
	return mirrorPath;
}

function appendPart(parts: string[], files: Set<string>, rel: string, diff: string): void {
	if (diff.trim().length === 0) return;
	parts.push(diff.endsWith("\n") ? diff : `${diff}\n`);
	files.add(rel);
}

/**
 * Collect the run's net patch. Never throws and never mutates the workspace: every
 * git invocation is read-only.
 */
export function collectRecoverablePatch(baseline: RecoverablePatchBaseline): RecoverablePatchResult {
	if (baseline.captureError !== undefined) {
		return { status: "collection-failed", error: baseline.captureError };
	}
	if (baseline.baselineRef === null) {
		return {
			status: "unavailable",
			reason: baseline.unavailableReason ?? "workspace is not a git work tree with a baseline commit",
		};
	}
	try {
		const root = baseline.workspace;
		const parts: string[] = [];
		const files = new Set<string>();

		const tracked = git(root, ["diff", ...DIFF_FLAGS, "--binary", baseline.baselineRef, "--"]);
		if (tracked.trim().length > 0) {
			parts.push(tracked.endsWith("\n") ? tracked : `${tracked}\n`);
			const names = splitNulPaths(
				git(root, ["diff", "--name-only", "-z", ...DIFF_FLAGS, baseline.baselineRef, "--"]),
			);
			for (const name of names) files.add(name);
		}

		const currentUntracked = new Set(
			splitNulPaths(git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--full-name"])),
		);
		const candidates = [...new Set([...baseline.untracked.keys(), ...currentUntracked])].sort();
		for (const rel of candidates) {
			const baselineDigest = baseline.untracked.get(rel);
			const present = currentUntracked.has(rel);

			if (baselineDigest === undefined) {
				if (!present) continue;
				const diff = normalizeNoIndexDiff(noIndexDiff(root, GIT_NULL_PATH, path.join(root, rel)), rel, "new");
				appendPart(parts, files, rel, diff);
				continue;
			}

			if (!present) {
				const absolute = path.join(root, rel);
				// A baseline-untracked path that is present but no longer listed is now
				// tracked (or ignored); do not misreport it as a deletion. Deletion is
				// only real when the path is gone from the workspace.
				if (existsSync(absolute)) continue;
				const diff = normalizeNoIndexDiff(
					noIndexDiff(root, baselineMirrorPath(baseline, rel), GIT_NULL_PATH),
					rel,
					"deleted",
				);
				appendPart(parts, files, rel, diff);
				continue;
			}

			const absolute = path.join(root, rel);
			let contents: Buffer;
			try {
				contents = readFileSync(absolute);
			} catch (error) {
				throw new Error(`could not read ${rel}: ${errorMessage(error)}`);
			}
			if (sha256(contents) === baselineDigest) continue;
			const diff = normalizeNoIndexDiff(
				noIndexDiff(root, baselineMirrorPath(baseline, rel), absolute),
				rel,
				"modified",
			);
			appendPart(parts, files, rel, diff);
		}

		const patch = parts.join("");
		if (patch.length === 0) return { status: "empty" };
		return {
			status: "patch",
			patch,
			files: [...files].sort(),
			bytes: Buffer.byteLength(patch),
			sha256: sha256(patch),
		};
	} catch (error) {
		return { status: "collection-failed", error: errorMessage(error) };
	}
}
