import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils";
import {
	capturePortableWorktree,
	PORTABLE_WORKTREE_DEFAULT_MAX_BYTES,
	PortableWorktreeError,
	type PortableWorktreeManifest,
	restorePortableWorktree,
} from "../../src/sdk";

interface GitResult {
	readonly stdout: Buffer;
	readonly stderr: Buffer;
	readonly exitCode: number;
}

interface Fixture {
	readonly temp: TempDir;
	readonly root: string;
	readonly baseRepo: string;
	readonly source: string;
	readonly dest: string;
	readonly baseCommit: string;
}

const tempDirs: TempDir[] = [];

afterEach(() => {
	for (const tempDir of tempDirs.splice(0)) tempDir.removeSync();
});

function gitSync(cwd: string, args: string[], stdin?: string): GitResult {
	const proc = Bun.spawnSync(["git", ...args], {
		cwd,
		stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
		},
	});
	return {
		stdout: Buffer.from(proc.stdout),
		stderr: Buffer.from(proc.stderr),
		exitCode: proc.exitCode ?? 1,
	};
}

function git(cwd: string, args: string[], stdin?: string): string {
	const result = gitSync(cwd, args, stdin);
	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr.toString("utf8")}`);
	}
	return result.stdout.toString("utf8");
}

function gitLines(repo: string, args: string[]): string[] {
	return git(repo, args)
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0)
		.sort(compareStrings);
}

function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function sorted(values: readonly string[]): string[] {
	return [...values].sort(compareStrings);
}

// Recompute the digest in canonical order so validation reaches the object checks.
function recomputePackageDigest(manifest: PortableWorktreeManifest, body: Uint8Array): string {
	const hash = crypto.createHash("sha256");
	hash.update(
		JSON.stringify({
			format: manifest.format,
			version: manifest.version,
			baseCommit: manifest.baseCommit,
			headCommit: manifest.headCommit,
			headRef: manifest.headRef,
			objectFormat: manifest.objectFormat,
			historyPack: manifest.historyPack
				? {
						offset: manifest.historyPack.offset,
						sizeBytes: manifest.historyPack.sizeBytes,
						sha256: manifest.historyPack.sha256,
					}
				: null,
			scope: {
				commits: manifest.scope.commits,
				staged: manifest.scope.staged.map(entry => ({
					path: entry.path,
					change: entry.change,
					mode: entry.mode,
					gitOid: entry.gitOid,
					sizeBytes: entry.sizeBytes,
					offset: entry.offset,
					sha256: entry.sha256,
				})),
				unstaged: manifest.scope.unstaged.map(entry => ({
					path: entry.path,
					change: entry.change,
					kind: entry.kind,
					mode: entry.mode,
					sizeBytes: entry.sizeBytes,
					offset: entry.offset,
					sha256: entry.sha256,
				})),
				untracked: manifest.scope.untracked.map(entry => ({
					path: entry.path,
					kind: entry.kind,
					mode: entry.mode,
					sizeBytes: entry.sizeBytes,
					offset: entry.offset,
					sha256: entry.sha256,
				})),
				paths: manifest.scope.paths,
			},
			sizeBytes: manifest.sizeBytes,
			bodySizeBytes: manifest.bodySizeBytes,
			limitations: manifest.limitations,
		}),
		"utf8",
	);
	hash.update("\0", "utf8");
	hash.update(body);
	return hash.digest("hex");
}

function forgeStagedEntryOid(
	bytes: Uint8Array,
	entryPath: string,
	forgedOid: string,
): { bytes: Uint8Array; digest: string } {
	const manifestLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, false);
	const manifest = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(12, 12 + manifestLength)),
	) as PortableWorktreeManifest;
	if (!manifest.scope.staged.some(entry => entry.path === entryPath)) {
		throw new Error(`Staged entry not found in package: ${entryPath}`);
	}
	const forged: PortableWorktreeManifest = {
		...manifest,
		scope: {
			...manifest.scope,
			staged: manifest.scope.staged.map(entry =>
				entry.path === entryPath ? { ...entry, gitOid: forgedOid } : entry,
			),
		},
	};
	const body = bytes.subarray(12 + manifestLength);
	const digest = recomputePackageDigest(forged, body);
	const manifestBytes = Buffer.from(JSON.stringify({ ...forged, sha256: digest }), "utf8");
	if (manifestBytes.byteLength !== manifestLength) {
		throw new Error("Forged manifest changed length unexpectedly.");
	}
	const header = Buffer.from(bytes.subarray(0, 12));
	header.writeUInt32BE(manifestBytes.byteLength, 8);
	return { bytes: Buffer.concat([header, manifestBytes, body]), digest };
}

async function writeFile(filePath: string, content: string, mode?: number): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, content);
	if (mode !== undefined) await fs.chmod(filePath, mode);
}

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await fs.lstat(filePath);
		return true;
	} catch (error) {
		if ((error as { code?: string } | null)?.code === "ENOENT") return false;
		throw error;
	}
}

async function expectPortableError(
	operation: () => Promise<unknown>,
	code: PortableWorktreeError["code"],
): Promise<PortableWorktreeError> {
	let rejected = false;
	let thrown: unknown;
	try {
		await operation();
	} catch (error) {
		rejected = true;
		thrown = error;
	}
	if (!rejected) throw new Error(`Expected PortableWorktreeError(${code}) but the operation succeeded.`);
	if (!(thrown instanceof PortableWorktreeError)) throw thrown;
	expect(thrown.code).toBe(code);
	return thrown;
}

async function createFixture(): Promise<Fixture> {
	const temp = TempDir.createSync("@gjc-portable-worktree-");
	tempDirs.push(temp);
	const root = await fs.realpath(temp.path());
	const baseRepo = path.join(root, "base");
	await fs.mkdir(baseRepo);
	git(baseRepo, ["init", "-q"]);
	git(baseRepo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
	git(baseRepo, ["config", "user.name", "Portable Test"]);
	git(baseRepo, ["config", "user.email", "portable@example.test"]);

	await writeFile(path.join(baseRepo, "README.md"), "base readme\n");
	await writeFile(path.join(baseRepo, "dir", "keep.txt"), "base keep\n");
	await writeFile(path.join(baseRepo, "old.txt"), "old file\n");
	await writeFile(path.join(baseRepo, "delete-unstaged.txt"), "delete me unstaged\n");
	await writeFile(path.join(baseRepo, "script.sh"), "#!/bin/sh\necho base\n", 0o755);
	await writeFile(path.join(baseRepo, "staged-mode.sh"), "#!/bin/sh\necho staged mode\n", 0o644);
	await writeFile(path.join(baseRepo, "mode-change.sh"), "#!/bin/sh\necho unstaged mode\n", 0o644);
	await writeFile(path.join(baseRepo, ".gitignore"), "*.tmp\nignored-dir/\n");

	git(baseRepo, ["add", "."]);
	git(baseRepo, ["commit", "-q", "-m", "base"]);
	const baseCommit = git(baseRepo, ["rev-parse", "HEAD"]).trim();

	const source = path.join(root, "source");
	const dest = path.join(root, "dest");
	git(root, ["clone", "-q", "--no-local", baseRepo, source]);
	git(root, ["clone", "-q", "--no-local", baseRepo, dest]);
	for (const repo of [source, dest]) {
		git(repo, ["config", "user.name", "Portable Test"]);
		git(repo, ["config", "user.email", "portable@example.test"]);
	}
	return { temp, root, baseRepo, source, dest, baseCommit };
}

describe("portable worktree SDK handoff", () => {
	it("captures unpushed history plus staged, unstaged, and selected untracked changes and restores a fresh isolated worktree", async () => {
		const fixture = await createFixture();
		const { source, dest, baseCommit, root } = fixture;

		await writeFile(path.join(source, "README.md"), "readme commit one\n");
		git(source, ["add", "README.md"]);
		git(source, ["commit", "-q", "-m", "unpushed one"]);
		await writeFile(path.join(source, "feature.txt"), "feature from unpushed commit two\n");
		git(source, ["add", "feature.txt"]);
		git(source, ["commit", "-q", "-m", "unpushed two"]);
		const sourceHead = git(source, ["rev-parse", "HEAD"]).trim();

		// Staged changes.
		await writeFile(path.join(source, "staged-new.txt"), "staged new\n");
		await writeFile(path.join(source, "dir", "keep.txt"), "staged keep\n");
		await fs.symlink("README.md", path.join(source, "safe-link"));
		await fs.chmod(path.join(source, "staged-mode.sh"), 0o755);
		git(source, ["add", "staged-new.txt", "dir/keep.txt", "safe-link", "staged-mode.sh"]);
		git(source, ["rm", "-q", "old.txt"]);

		// Unstaged changes layered over the staged snapshot.
		await writeFile(path.join(source, "dir", "keep.txt"), "unstaged keep\n");
		await writeFile(path.join(source, "script.sh"), "#!/bin/sh\necho unstaged\n");
		await fs.rm(path.join(source, "delete-unstaged.txt"));
		await fs.chmod(path.join(source, "mode-change.sh"), 0o755);

		// Explicitly selected untracked files.
		await writeFile(path.join(source, "selected.txt"), "selected file\n");
		await writeFile(path.join(source, "selected-dir", "nested.txt"), "selected nested file\n");
		await fs.symlink("selected.txt", path.join(source, "untracked-link"));
		await writeFile(path.join(source, ".env.example"), "EXAMPLE=1\n");

		// Unselected and ignored files must not be transferred.
		await writeFile(path.join(source, "unselected.txt"), "must stay local\n");
		await writeFile(path.join(source, "scratch.tmp"), "ignored tmp\n");
		await writeFile(path.join(source, "ignored-dir", "file.txt"), "ignored directory\n");

		const sourceHeadBeforeCapture = git(source, ["rev-parse", "HEAD"]).trim();
		const sourceStatusBeforeCapture = git(source, ["status", "--porcelain=v1", "-uall"]);
		const captured = await capturePortableWorktree({
			cwd: source,
			base: baseCommit,
			untracked: ["selected.txt", "selected-dir/nested.txt", "untracked-link", ".env.example"],
		});

		expect(captured.digest).toBe(captured.manifest.sha256);
		expect(captured.digest).toMatch(/^[0-9a-f]{64}$/);
		expect(captured.bytes.byteLength).toBe(captured.manifest.sizeBytes);
		expect(captured.manifest.format).toBe("gjc-portable-worktree");
		expect(captured.manifest.version).toBe(1);
		expect(captured.manifest.baseCommit).toBe(baseCommit);
		expect(captured.manifest.headCommit).toBe(sourceHead);
		expect(captured.manifest.headRef).toBe("refs/heads/main");
		expect(captured.manifest.objectFormat).toBe("sha1");
		expect(captured.manifest.limitations.length).toBeGreaterThan(0);
		expect(captured.manifest.historyPack).not.toBeNull();
		expect(captured.manifest.historyPack?.offset).toBe(0);
		expect(captured.manifest.historyPack?.sizeBytes).toBeGreaterThan(0);
		expect(captured.manifest.historyPack?.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(captured.manifest.scope.commits).toEqual(sorted(captured.manifest.scope.commits));
		expect(captured.manifest.scope.commits.length).toBe(2);
		expect(captured.manifest.scope.commits).toContain(sourceHead);

		const stagedPaths = ["dir/keep.txt", "old.txt", "safe-link", "staged-mode.sh", "staged-new.txt"];
		const unstagedPaths = ["delete-unstaged.txt", "dir/keep.txt", "mode-change.sh", "script.sh"];
		const untrackedPaths = [".env.example", "selected-dir/nested.txt", "selected.txt", "untracked-link"];
		expect(captured.manifest.scope.staged.map(entry => entry.path)).toEqual(stagedPaths);
		expect(captured.manifest.scope.unstaged.map(entry => entry.path)).toEqual(unstagedPaths);
		expect(captured.manifest.scope.untracked.map(entry => entry.path)).toEqual(untrackedPaths);
		expect(captured.manifest.scope.paths).toEqual(
			sorted([...new Set([...stagedPaths, ...unstagedPaths, ...untrackedPaths])]),
		);
		const allScopePaths = captured.manifest.scope.paths.join("\n");
		expect(allScopePaths).not.toContain("unselected.txt");
		expect(allScopePaths).not.toContain("scratch.tmp");
		expect(allScopePaths).not.toContain("ignored-dir");

		const stagedByPath = new Map(captured.manifest.scope.staged.map(entry => [entry.path, entry] as const));
		expect(stagedByPath.get("dir/keep.txt")?.change).toBe("modified");
		expect(stagedByPath.get("dir/keep.txt")?.sizeBytes).toBe("staged keep\n".length);
		expect(stagedByPath.get("old.txt")?.change).toBe("deleted");
		expect(stagedByPath.get("old.txt")?.mode).toBeNull();
		expect(stagedByPath.get("old.txt")?.gitOid).toBeNull();
		expect(stagedByPath.get("old.txt")?.offset).toBeNull();
		expect(stagedByPath.get("old.txt")?.sha256).toBeNull();
		expect(stagedByPath.get("safe-link")?.change).toBe("added");
		expect(stagedByPath.get("safe-link")?.mode).toBe("120000");
		expect(stagedByPath.get("safe-link")?.sizeBytes).toBe("README.md".length);
		expect(stagedByPath.get("staged-mode.sh")?.change).toBe("mode");
		expect(stagedByPath.get("staged-mode.sh")?.mode).toBe("100755");
		expect(stagedByPath.get("staged-mode.sh")?.sizeBytes).toBeNull();
		expect(stagedByPath.get("staged-mode.sh")?.offset).toBeNull();
		expect(stagedByPath.get("staged-mode.sh")?.sha256).toBeNull();
		expect(stagedByPath.get("staged-new.txt")?.change).toBe("added");
		expect(stagedByPath.get("staged-new.txt")?.mode).toBe("100644");

		const unstagedByPath = new Map(captured.manifest.scope.unstaged.map(entry => [entry.path, entry] as const));
		expect(unstagedByPath.get("delete-unstaged.txt")?.change).toBe("deleted");
		expect(unstagedByPath.get("delete-unstaged.txt")?.sha256).toBeNull();
		expect(unstagedByPath.get("dir/keep.txt")?.change).toBe("modified");
		expect(unstagedByPath.get("dir/keep.txt")?.kind).toBe("file");
		expect(unstagedByPath.get("dir/keep.txt")?.sizeBytes).toBe("unstaged keep\n".length);
		expect(unstagedByPath.get("mode-change.sh")?.change).toBe("mode");
		expect(unstagedByPath.get("mode-change.sh")?.kind).toBe("file");
		expect(unstagedByPath.get("mode-change.sh")?.mode).toBe("100755");
		expect(unstagedByPath.get("mode-change.sh")?.sizeBytes).toBeNull();
		expect(unstagedByPath.get("script.sh")?.change).toBe("modified");
		expect(unstagedByPath.get("script.sh")?.mode).toBe("100755");

		const untrackedByPath = new Map(captured.manifest.scope.untracked.map(entry => [entry.path, entry] as const));
		expect(untrackedByPath.get("untracked-link")?.kind).toBe("symlink");
		expect(untrackedByPath.get("untracked-link")?.mode).toBe("120000");
		expect(untrackedByPath.get("untracked-link")?.sizeBytes).toBe("selected.txt".length);
		expect(untrackedByPath.get("selected-dir/nested.txt")?.kind).toBe("file");
		expect(untrackedByPath.get("selected-dir/nested.txt")?.mode).toBe("100644");
		expect(untrackedByPath.get(".env.example")?.mode).toBe("100644");

		expect(git(source, ["rev-parse", "HEAD"]).trim()).toBe(sourceHeadBeforeCapture);
		expect(git(source, ["status", "--porcelain=v1", "-uall"])).toBe(sourceStatusBeforeCapture);

		const destHeadBefore = git(dest, ["rev-parse", "HEAD"]).trim();
		const sentinelPath = path.join(dest, "dest-sentinel.txt");
		await writeFile(sentinelPath, "destination original checkout\n");
		const restoredPath = path.join(root, "restored-worktree");
		const restored = await restorePortableWorktree({
			cwd: dest,
			worktreePath: restoredPath,
			bytes: captured.bytes,
			expectedDigest: captured.digest,
		});

		expect(restored.worktreePath).toBe(restoredPath);
		expect(restored.headCommit).toBe(sourceHead);
		expect(restored.baseCommit).toBe(baseCommit);
		expect(restored.digest).toBe(captured.digest);
		expect(restored.limitations.length).toBeGreaterThan(0);

		expect(git(restored.worktreePath, ["rev-parse", "HEAD"]).trim()).toBe(sourceHead);
		expect(gitSync(restored.worktreePath, ["symbolic-ref", "-q", "HEAD"]).exitCode).toBe(1);
		expect(await fs.readFile(path.join(restored.worktreePath, "README.md"), "utf8")).toBe("readme commit one\n");
		expect(await fs.readFile(path.join(restored.worktreePath, "feature.txt"), "utf8")).toBe(
			"feature from unpushed commit two\n",
		);
		expect(await fs.readFile(path.join(restored.worktreePath, "staged-new.txt"), "utf8")).toBe("staged new\n");
		expect(await fs.readFile(path.join(restored.worktreePath, "dir", "keep.txt"), "utf8")).toBe("unstaged keep\n");
		expect(git(restored.worktreePath, ["show", ":dir/keep.txt"])).toBe("staged keep\n");
		expect(await fs.readFile(path.join(restored.worktreePath, "script.sh"), "utf8")).toBe(
			"#!/bin/sh\necho unstaged\n",
		);
		expect(await fs.readFile(path.join(restored.worktreePath, "selected.txt"), "utf8")).toBe("selected file\n");
		expect(await fs.readFile(path.join(restored.worktreePath, "selected-dir", "nested.txt"), "utf8")).toBe(
			"selected nested file\n",
		);
		expect(await fs.readFile(path.join(restored.worktreePath, ".env.example"), "utf8")).toBe("EXAMPLE=1\n");

		expect(await pathExists(path.join(restored.worktreePath, "old.txt"))).toBe(false);
		expect(await pathExists(path.join(restored.worktreePath, "delete-unstaged.txt"))).toBe(false);
		expect(await pathExists(path.join(restored.worktreePath, "unselected.txt"))).toBe(false);
		expect(await pathExists(path.join(restored.worktreePath, "scratch.tmp"))).toBe(false);
		expect(await pathExists(path.join(restored.worktreePath, "ignored-dir"))).toBe(false);

		expect(gitLines(restored.worktreePath, ["diff", "--cached", "--name-only"])).toEqual(stagedPaths);
		expect(gitLines(restored.worktreePath, ["diff", "--name-only"])).toEqual(unstagedPaths);
		expect(gitLines(restored.worktreePath, ["ls-files", "--others", "--exclude-standard"])).toEqual(untrackedPaths);
		expect(git(restored.worktreePath, ["status", "--porcelain=v1", "--", "dir/keep.txt"]).trimEnd()).toBe(
			"MM dir/keep.txt",
		);
		expect(git(restored.worktreePath, ["status", "--porcelain=v1", "--", "safe-link"]).trimEnd()).toBe(
			"A  safe-link",
		);
		expect(await fs.readlink(path.join(restored.worktreePath, "safe-link"))).toBe("README.md");
		expect(await fs.readlink(path.join(restored.worktreePath, "untracked-link"))).toBe("selected.txt");
		const safeLinkStat = await fs.lstat(path.join(restored.worktreePath, "safe-link"));
		expect(safeLinkStat.isSymbolicLink()).toBe(true);
		expect((await fs.lstat(path.join(restored.worktreePath, "staged-mode.sh"))).mode & 0o111).not.toBe(0);
		expect((await fs.lstat(path.join(restored.worktreePath, "mode-change.sh"))).mode & 0o111).not.toBe(0);
		expect((await fs.lstat(path.join(restored.worktreePath, "script.sh"))).mode & 0o111).not.toBe(0);

		// Original destination checkout must remain untouched.
		expect(git(dest, ["rev-parse", "HEAD"]).trim()).toBe(destHeadBefore);
		expect(git(dest, ["symbolic-ref", "--short", "HEAD"]).trim()).toBe("main");
		expect(await fs.readFile(sentinelPath, "utf8")).toBe("destination original checkout\n");
		expect(git(dest, ["status", "--porcelain=v1", "-uall"]).trimEnd()).toBe("?? dest-sentinel.txt");
		expect(await pathExists(path.join(dest, "selected.txt"))).toBe(false);
		expect(git(dest, ["worktree", "list", "--porcelain"])).toContain(`worktree ${restored.worktreePath}`);
	});

	it("rejects sensitive paths in unpushed history and explicit untracked selections", async () => {
		const fixture = await createFixture();
		const { source, baseCommit } = fixture;

		await writeFile(path.join(source, ".env"), "SECRET_VALUE=1\n");
		git(source, ["add", ".env"]);
		git(source, ["commit", "-q", "-m", "add secret"]);
		await fs.rm(path.join(source, ".env"));
		git(source, ["add", "-A"]);
		git(source, ["commit", "-q", "-m", "remove secret"]);

		const historyError = await expectPortableError(
			() => capturePortableWorktree({ cwd: source, base: baseCommit }),
			"sensitive_path",
		);
		expect(historyError.details.path).toBe(".env");

		git(source, ["reset", "--hard", baseCommit]);
		await writeFile(path.join(source, ".env"), "UNTRACKED_SECRET=1\n");
		const untrackedError = await expectPortableError(
			() => capturePortableWorktree({ cwd: source, base: baseCommit, untracked: [".env"] }),
			"sensitive_path",
		);
		expect(untrackedError.details.path).toBe(".env");
	});

	it("rejects unsafe absolute, escaping, and parent-symlink paths", async () => {
		const fixture = await createFixture();
		const { source, baseCommit, root } = fixture;

		await fs.symlink("../outside.txt", path.join(source, "escape-link"));
		git(source, ["add", "escape-link"]);
		await expectPortableError(() => capturePortableWorktree({ cwd: source, base: baseCommit }), "unsafe_symlink");
		git(source, ["reset", "-q"]);
		await fs.rm(path.join(source, "escape-link"), { force: true });

		await fs.symlink("/etc/hosts", path.join(source, "absolute-link"));
		git(source, ["add", "absolute-link"]);
		const absoluteError = await expectPortableError(
			() => capturePortableWorktree({ cwd: source, base: baseCommit }),
			"unsafe_symlink",
		);
		expect(absoluteError.details.path).toBe("absolute-link");
		git(source, ["reset", "-q"]);
		await fs.rm(path.join(source, "absolute-link"), { force: true });

		const outsideDir = path.join(root, "outside");
		await writeFile(path.join(outsideDir, "secret.txt"), "outside worktree\n");
		await fs.symlink("../outside", path.join(source, "linkdir"));
		const parentError = await expectPortableError(
			() =>
				capturePortableWorktree({
					cwd: source,
					base: baseCommit,
					untracked: ["linkdir/secret.txt"],
				}),
			"unsafe_symlink",
		);
		expect(parentError.details.path).toBe("linkdir/secret.txt");
	});

	it("rejects submodule gitlinks and unmerged index entries", async () => {
		const fixture = await createFixture();
		const { source, baseCommit } = fixture;

		git(source, ["update-index", "--add", "--cacheinfo", "160000", baseCommit, "submodule"]);
		const submoduleError = await expectPortableError(
			() => capturePortableWorktree({ cwd: source, base: baseCommit }),
			"submodule",
		);
		expect(submoduleError.details.path).toBe("submodule");

		const conflictFixture = await createFixture();
		git(conflictFixture.source, ["checkout", "-q", "-b", "side"]);
		await writeFile(path.join(conflictFixture.source, "README.md"), "side change\n");
		git(conflictFixture.source, ["add", "README.md"]);
		git(conflictFixture.source, ["commit", "-q", "-m", "side"]);
		git(conflictFixture.source, ["checkout", "-q", "main"]);
		await writeFile(path.join(conflictFixture.source, "README.md"), "main change\n");
		git(conflictFixture.source, ["add", "README.md"]);
		git(conflictFixture.source, ["commit", "-q", "-m", "main"]);
		const merge = gitSync(conflictFixture.source, ["merge", "side"]);
		expect(merge.exitCode).not.toBe(0);
		await expectPortableError(
			() => capturePortableWorktree({ cwd: conflictFixture.source, base: conflictFixture.baseCommit }),
			"unmerged_index",
		);
	});

	it("never executes repository hooks, filters, fsmonitor, or external diff commands", async () => {
		const fixture = await createFixture();
		const { source, dest, baseCommit, root } = fixture;
		const marker = path.join(root, "marker-ran");
		const hooksDir = path.join(root, "hostile-hooks");
		await fs.mkdir(hooksDir);

		await writeFile(path.join(source, ".gitattributes"), "*.txt filter=evil\n");
		await writeFile(path.join(source, "filtered.txt"), "committed filtered\n");
		git(source, ["add", ".gitattributes", "filtered.txt"]);
		git(source, ["commit", "-q", "-m", "attributes commit"]);
		await writeFile(path.join(source, "filtered.txt"), "staged filtered\n");
		git(source, ["add", "filtered.txt"]);
		await writeFile(path.join(source, "untracked.txt"), "untracked filtered\n");

		const hookScript = `#!/bin/sh\necho ran >> "${marker}"\n`;
		for (const hookName of [
			"post-checkout",
			"post-index-change",
			"post-merge",
			"reference-transaction",
			"pre-auto-gc",
		]) {
			await writeFile(path.join(hooksDir, hookName), hookScript, 0o755);
		}
		const hostileCommand = `sh -c 'echo ran >> "${marker}"'`;
		for (const repo of [source, dest]) {
			git(repo, ["config", "core.hooksPath", hooksDir]);
			git(repo, ["config", "core.fsmonitor", hostileCommand]);
			git(repo, ["config", "filter.evil.smudge", `sh -c 'echo ran >> "${marker}"; cat'`]);
			git(repo, ["config", "filter.evil.clean", `sh -c 'echo ran >> "${marker}"; cat'`]);
			git(repo, ["config", "filter.evil.required", "true"]);
			git(repo, ["config", "diff.external", hostileCommand]);
		}

		const captured = await capturePortableWorktree({
			cwd: source,
			base: baseCommit,
			untracked: ["untracked.txt"],
		});
		expect(await pathExists(marker)).toBe(false);

		const restoredPath = path.join(root, "restored-no-exec");
		await restorePortableWorktree({
			cwd: dest,
			worktreePath: restoredPath,
			bytes: captured.bytes,
			expectedDigest: captured.digest,
		});
		expect(await pathExists(marker)).toBe(false);
		expect(await fs.readFile(path.join(restoredPath, ".gitattributes"), "utf8")).toBe("*.txt filter=evil\n");
		expect(await fs.readFile(path.join(restoredPath, "filtered.txt"), "utf8")).toBe("staged filtered\n");
		expect(await fs.readFile(path.join(restoredPath, "untracked.txt"), "utf8")).toBe("untracked filtered\n");
	});

	it("guards target preflight, reviewed digest, size limits, and failed restores without touching the destination", async () => {
		const fixture = await createFixture();
		const { source, dest, baseCommit, root } = fixture;
		expect(PORTABLE_WORKTREE_DEFAULT_MAX_BYTES).toBe(32 * 1024 * 1024);

		await writeFile(path.join(source, "change.txt"), "captured change\n");
		const sourceStatusBeforeOversize = git(source, ["status", "--porcelain=v1", "-uall"]);
		await expectPortableError(
			() =>
				capturePortableWorktree({
					cwd: source,
					base: baseCommit,
					untracked: ["change.txt"],
					maxBytes: 64,
				}),
			"oversize",
		);
		expect(git(source, ["status", "--porcelain=v1", "-uall"])).toBe(sourceStatusBeforeOversize);

		const captured = await capturePortableWorktree({
			cwd: source,
			base: baseCommit,
			untracked: ["change.txt"],
		});
		const destHeadBefore = git(dest, ["rev-parse", "HEAD"]).trim();
		const destStatusBefore = git(dest, ["status", "--porcelain=v1", "-uall"]);

		const digestTarget = path.join(root, "wrong-digest-target");
		await expectPortableError(
			() =>
				restorePortableWorktree({
					cwd: dest,
					worktreePath: digestTarget,
					bytes: captured.bytes,
					expectedDigest: "0".repeat(64),
				}),
			"expected_digest_mismatch",
		);
		expect(await pathExists(digestTarget)).toBe(false);

		const oversizeTarget = path.join(root, "oversize-target");
		await expectPortableError(
			() =>
				restorePortableWorktree({
					cwd: dest,
					worktreePath: oversizeTarget,
					bytes: captured.bytes,
					expectedDigest: captured.digest,
					maxBytes: 64,
				}),
			"oversize",
		);
		expect(await pathExists(oversizeTarget)).toBe(false);

		const insideTarget = path.join(dest, "inside-restored");
		await expectPortableError(
			() =>
				restorePortableWorktree({
					cwd: dest,
					worktreePath: insideTarget,
					bytes: captured.bytes,
					expectedDigest: captured.digest,
				}),
			"target_inside_checkout",
		);
		expect(await pathExists(insideTarget)).toBe(false);

		const dotDotPrefixTarget = path.join(dest, "..evil");
		await expectPortableError(
			() =>
				restorePortableWorktree({
					cwd: dest,
					worktreePath: dotDotPrefixTarget,
					bytes: captured.bytes,
					expectedDigest: captured.digest,
				}),
			"target_inside_checkout",
		);
		expect(await pathExists(dotDotPrefixTarget)).toBe(false);

		const existingTarget = path.join(root, "existing-target");
		const existingSentinel = path.join(existingTarget, "sentinel.txt");
		await writeFile(existingSentinel, "must not be overwritten\n");
		await expectPortableError(
			() =>
				restorePortableWorktree({
					cwd: dest,
					worktreePath: existingTarget,
					bytes: captured.bytes,
					expectedDigest: captured.digest,
				}),
			"target_exists",
		);
		expect(await fs.readFile(existingSentinel, "utf8")).toBe("must not be overwritten\n");

		expect(git(dest, ["rev-parse", "HEAD"]).trim()).toBe(destHeadBefore);
		expect(git(dest, ["status", "--porcelain=v1", "-uall"])).toBe(destStatusBefore);
	});
	it("rejects intent-to-add index entries while transferring a real staged empty file", async () => {
		const intentFixture = await createFixture();
		await writeFile(path.join(intentFixture.source, "intent-add.txt"), "intent to add content\n");
		git(intentFixture.source, ["add", "-N", "intent-add.txt"]);
		await expectPortableError(
			() => capturePortableWorktree({ cwd: intentFixture.source, base: intentFixture.baseCommit }),
			"intent_to_add",
		);

		const emptyFixture = await createFixture();
		await writeFile(path.join(emptyFixture.source, "empty.txt"), "");
		git(emptyFixture.source, ["add", "empty.txt"]);
		const emptyOid = git(emptyFixture.source, ["hash-object", "-w", "--stdin"], "").trim();
		const captured = await capturePortableWorktree({ cwd: emptyFixture.source, base: emptyFixture.baseCommit });
		const staged = captured.manifest.scope.staged.find(entry => entry.path === "empty.txt");
		expect(staged?.change).toBe("added");
		expect(staged?.mode).toBe("100644");
		expect(staged?.gitOid).toBe(emptyOid);
		expect(staged?.sizeBytes).toBe(0);

		const restoredPath = path.join(emptyFixture.root, "empty-restored");
		const restored = await restorePortableWorktree({
			cwd: emptyFixture.dest,
			worktreePath: restoredPath,
			bytes: captured.bytes,
			expectedDigest: captured.digest,
		});
		expect(await fs.readFile(path.join(restored.worktreePath, "empty.txt"), "utf8")).toBe("");
		expect(git(restored.worktreePath, ["status", "--porcelain=v1", "--", "empty.txt"]).trimEnd()).toBe(
			"A  empty.txt",
		);
	});

	it("rejects a forged mode-only staged object id even with a recomputed package digest", async () => {
		const fixture = await createFixture();
		const { source, dest, baseCommit, root } = fixture;
		await fs.chmod(path.join(source, "staged-mode.sh"), 0o755);
		git(source, ["add", "staged-mode.sh"]);
		const captured = await capturePortableWorktree({ cwd: source, base: baseCommit });
		const modeEntry = captured.manifest.scope.staged.find(entry => entry.path === "staged-mode.sh");
		const originalOid = git(source, ["rev-parse", "HEAD:staged-mode.sh"]).trim();
		expect(modeEntry?.change).toBe("mode");
		expect(modeEntry?.mode).toBe("100755");
		expect(modeEntry?.gitOid).toBe(originalOid);
		expect(modeEntry?.sizeBytes).toBeNull();
		expect(modeEntry?.offset).toBeNull();
		expect(modeEntry?.sha256).toBeNull();

		const forgedOid = git(source, ["rev-parse", "HEAD:README.md"]).trim();
		expect(forgedOid).not.toBe(originalOid);
		const forged = forgeStagedEntryOid(captured.bytes, "staged-mode.sh", forgedOid);
		const target = path.join(root, "forged-mode-restored");
		await expectPortableError(
			() =>
				restorePortableWorktree({
					cwd: dest,
					worktreePath: target,
					bytes: forged.bytes,
					expectedDigest: forged.digest,
				}),
			"invalid_package",
		);
		expect(await pathExists(target)).toBe(false);
	});

	it("refuses sparse omissions rather than transporting them as deletions", async () => {
		const { source, baseCommit } = await createFixture();
		git(source, ["sparse-checkout", "set", "--cone", "not-in-tree"]);
		expect(await pathExists(path.join(source, "dir/keep.txt"))).toBe(false);
		await expectPortableError(() => capturePortableWorktree({ cwd: source, base: baseCommit }), "sparse_index");
	});

	it("rejects chained and cyclic symlink destinations", async () => {
		const { source, baseCommit } = await createFixture();
		await fs.symlink("../safe", path.join(source, "dir/link"));
		await fs.symlink("dir/link/../../.gitconfig", path.join(source, "escape"));
		await expectPortableError(
			() => capturePortableWorktree({ cwd: source, base: baseCommit, untracked: ["dir/link", "escape"] }),
			"unsafe_symlink",
		);
		await fs.symlink("two", path.join(source, "one"));
		await fs.symlink("one", path.join(source, "two"));
		await expectPortableError(
			() => capturePortableWorktree({ cwd: source, base: baseCommit, untracked: ["one", "two"] }),
			"unsafe_symlink",
		);
	});

	it("refuses a metadata-heavy manifest even without file payloads", async () => {
		const { source } = await createFixture();
		const oid = git(source, ["rev-parse", "HEAD:README.md"]).trim();
		const records = Array.from({ length: 2500 }, (_, i) => `100644 ${oid}\t${"x".repeat(220)}-${i}\n`).join("");
		const update = gitSync(source, ["update-index", "--index-info"], records);
		expect(update.exitCode).toBe(0);
		git(source, ["commit", "-qm", "large index"]);
		await expectPortableError(() => capturePortableWorktree({ cwd: source, base: "HEAD" }), "oversize");
	}, 30000);

	it("supports base-only packages and rejects destinations missing the common base", async () => {
		const fixture = await createFixture();
		const captured = await capturePortableWorktree({ cwd: fixture.source, base: fixture.baseCommit });
		expect(captured.manifest.scope.commits).toEqual([]);
		expect(captured.manifest.historyPack).toBeNull();

		const unrelated = path.join(fixture.root, "unrelated");
		await fs.mkdir(unrelated);
		git(unrelated, ["init", "-q"]);
		git(unrelated, ["symbolic-ref", "HEAD", "refs/heads/main"]);
		git(unrelated, ["config", "user.name", "Portable Test"]);
		git(unrelated, ["config", "user.email", "portable@example.test"]);
		await writeFile(path.join(unrelated, "README.md"), "unrelated base\n");
		git(unrelated, ["add", "."]);
		git(unrelated, ["commit", "-q", "-m", "unrelated base"]);
		const unrelatedHead = git(unrelated, ["rev-parse", "HEAD"]).trim();

		const target = path.join(fixture.root, "unrelated-restored");
		await expectPortableError(
			() =>
				restorePortableWorktree({
					cwd: unrelated,
					worktreePath: target,
					bytes: captured.bytes,
					expectedDigest: captured.digest,
				}),
			"missing_base",
		);
		expect(await pathExists(target)).toBe(false);
		expect(git(unrelated, ["rev-parse", "HEAD"]).trim()).toBe(unrelatedHead);
		expect(git(unrelated, ["status", "--porcelain=v1", "-uall"]).trim()).toBe("");
	});

	it("reports rollback_failed when the path is gone but Git worktree registration remains", async () => {
		const fixture = await createFixture();
		const { source, dest, baseCommit, root } = fixture;
		const captured = await capturePortableWorktree({ cwd: source, base: baseCommit });
		const target = path.join(root, "rollback-uncertain");
		const realGit = Bun.which("git");
		if (!realGit) throw new Error("git is not on PATH");
		const shimDir = path.join(root, "git-shim");
		await writeFile(
			path.join(shimDir, "git"),
			`#!/bin/sh
target=
for arg in "$@"; do
  case "$arg" in
    */rollback-uncertain) target="$arg" ;;
  esac
done
"${realGit}" "$@"
status=$?
if [ -n "$target" ] && [ -d "$target" ]; then
  mv "$target" "$target.displaced" || exit 2
  echo "simulated partial worktree add failure" >&2
  exit 1
fi
exit $status
`,
			0o755,
		);
		const savedPath = process.env.PATH;
		process.env.PATH = `${shimDir}${path.delimiter}${savedPath ?? ""}`;
		let failure: PortableWorktreeError;
		try {
			failure = await expectPortableError(
				() =>
					restorePortableWorktree({
						cwd: dest,
						worktreePath: target,
						bytes: captured.bytes,
						expectedDigest: captured.digest,
					}),
				"rollback_failed",
			);
		} finally {
			if (savedPath === undefined) delete process.env.PATH;
			else process.env.PATH = savedPath;
		}
		expect(failure.details.rollback).toBe("failed");
		expect(failure.details.path).toBe(target);
		expect(await pathExists(path.join(`${target}.displaced`, ".git"))).toBe(true);
		expect(await pathExists(target)).toBe(false);
		expect(git(dest, ["worktree", "list", "--porcelain"])).toContain(`worktree ${target}`);
		expect((await fs.readdir(path.join(dest, ".git", "worktrees"))).length).toBeGreaterThan(0);
	});
});
