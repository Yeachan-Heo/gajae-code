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
 *   - The patch is produced with `git diff` and `git diff --no-index` only. Nothing
 *     is staged, reset, or written inside the workspace, so the index and working
 *     tree are untouched.
 *   - Collection failure is reported distinctly from an empty diff so it can never
 *     masquerade as "the run made no edits" or mask the terminal provider failure.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";

export interface RecoverablePatchBaseline {
	workspace: string;
	/** Commit-ish whose tree is the run's starting state (HEAD or a stash-created commit). */
	baselineRef: string | null;
	/** Untracked paths present at baseline, with their content sha256. */
	untracked: Map<string, string>;
	/** Temp mirror of baseline untracked contents, used to diff later edits to them. */
	mirrorDir: string | null;
}

export type RecoverablePatchResult =
	| { status: "patch"; patch: string; files: string[]; bytes: number; sha256: string }
	| { status: "empty" }
	| { status: "collection-failed"; error: string }
	| { status: "unavailable"; reason: string };

function git(workspace: string, args: string[]): string {
	return execFileSync("git", args, {
		env: projectSafeSpawnEnv(),
		cwd: workspace,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		maxBuffer: 64 * 1024 * 1024,
	});
}

function sha256(input: string | Buffer): string {
	return createHash("sha256").update(input).digest("hex");
}

function splitPaths(output: string): string[] {
	return output
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
}

/**
 * Snapshot the run's starting state. Returns `unavailable` outside a git worktree.
 * Writes no index or working-tree state; on a dirty tree the baseline is a
 * `git stash create` commit (dangling object only, never added to the stash list).
 */
export function captureRecoverablePatchBaseline(workspace: string): RecoverablePatchBaseline {
	try {
		git(workspace, ["rev-parse", "--is-inside-work-tree"]);
	} catch {
		return { workspace, baselineRef: null, untracked: new Map(), mirrorDir: null };
	}

	let baselineRef: string | null = null;
	try {
		const stashOid = git(workspace, ["stash", "create", "gjc-recoverable-baseline"]).trim();
		baselineRef = stashOid || git(workspace, ["rev-parse", "HEAD"]).trim() || null;
	} catch {
		try {
			baselineRef = git(workspace, ["rev-parse", "HEAD"]).trim() || null;
		} catch {
			baselineRef = null;
		}
	}

	const untracked = new Map<string, string>();
	let mirrorDir: string | null = null;
	let untrackedPaths: string[] = [];
	try {
		untrackedPaths = splitPaths(git(workspace, ["ls-files", "--others", "--exclude-standard"]));
	} catch {
		untrackedPaths = [];
	}
	for (const rel of untrackedPaths) {
		try {
			const contents = readFileSync(path.join(workspace, rel));
			untracked.set(rel, sha256(contents));
			if (mirrorDir === null) mirrorDir = mkdtempSync(path.join(os.tmpdir(), "gjc-recoverable-baseline-"));
			const mirrorPath = path.join(mirrorDir, rel);
			mkdirSync(path.dirname(mirrorPath), { recursive: true });
			writeFileSync(mirrorPath, contents);
		} catch {
			untracked.set(rel, "unreadable");
		}
	}
	return { workspace, baselineRef, untracked, mirrorDir };
}

export function disposeRecoverablePatchBaseline(baseline: RecoverablePatchBaseline | null): void {
	if (!baseline?.mirrorDir) return;
	try {
		rmSync(baseline.mirrorDir, { recursive: true, force: true });
	} catch {
		// A leftover temp mirror never changes the caller-visible patch.
	}
}

function noIndexDiff(workspace: string, spec: { oldPath: string; newPath: string; rel: string }): string {
	try {
		return git(workspace, ["diff", "--no-color", "--no-index", "--", spec.oldPath, spec.newPath]);
	} catch (error) {
		// `git diff --no-index` exits 1 when the files differ; the diff is on stdout.
		const stdout = (error as { stdout?: string }).stdout;
		return typeof stdout === "string" ? stdout : "";
	}
}

/** Rewrite `/dev/null`-relative or mirror-relative headers to repository-relative ones. */
function rewriteHeaders(diff: string, rel: string, options: { oldNull: boolean; hasOld: boolean }): string {
	if (!options.hasOld && options.oldNull) return diff;
	const lines = diff.split("\n");
	const rewritten: string[] = [];
	for (const line of lines) {
		if (line.startsWith("--- ")) rewritten.push(`--- a/${rel}`);
		else if (line.startsWith("+++ ")) rewritten.push(`+++ b/${rel}`);
		else rewritten.push(line);
	}
	return rewritten.join("\n");
}

/**
 * Collect the run's net patch. Never throws and never mutates the workspace: every
 * git invocation is read-only.
 */
export function collectRecoverablePatch(baseline: RecoverablePatchBaseline): RecoverablePatchResult {
	if (baseline.baselineRef === null) {
		return { status: "unavailable", reason: "workspace is not a git work tree with a baseline commit" };
	}
	try {
		const parts: string[] = [];
		const files: string[] = [];

		const tracked = git(baseline.workspace, ["diff", "--no-color", baseline.baselineRef]);
		if (tracked.trim().length > 0) {
			parts.push(tracked.endsWith("\n") ? tracked : `${tracked}\n`);
			for (const line of tracked.split("\n")) {
				if (line.startsWith("+++ b/")) files.push(line.slice("+++ b/".length));
			}
		}

		let currentUntracked: string[] = [];
		try {
			currentUntracked = splitPaths(git(baseline.workspace, ["ls-files", "--others", "--exclude-standard"]));
		} catch {
			currentUntracked = [];
		}
		for (const rel of currentUntracked) {
			const absolute = path.join(baseline.workspace, rel);
			let contents: Buffer;
			try {
				contents = readFileSync(absolute);
			} catch {
				continue;
			}
			const digest = sha256(contents);
			const baselineDigest = baseline.untracked.get(rel);
			if (baselineDigest === digest) continue;
			if (baselineDigest === undefined) {
				const diff = noIndexDiff(baseline.workspace, { oldPath: "/dev/null", newPath: rel, rel });
				if (diff.trim().length > 0) {
					parts.push(diff.endsWith("\n") ? diff : `${diff}\n`);
					files.push(rel);
				}
				continue;
			}
			if (baseline.mirrorDir === null) continue;
			const mirrorPath = path.join(baseline.mirrorDir, rel);
			const diff = noIndexDiff(baseline.workspace, {
				oldPath: mirrorPath,
				newPath: absolute,
				rel,
			});
			const normalized = rewriteHeaders(diff, rel, { oldNull: false, hasOld: true });
			if (normalized.trim().length > 0) {
				parts.push(normalized.endsWith("\n") ? normalized : `${normalized}\n`);
				files.push(rel);
			}
		}

		const patch = parts.join("");
		if (patch.length === 0) return { status: "empty" };
		return { status: "patch", patch, files, bytes: Buffer.byteLength(patch), sha256: sha256(patch) };
	} catch (error) {
		return { status: "collection-failed", error: error instanceof Error ? error.message : String(error) };
	}
}
