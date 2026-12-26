#!/usr/bin/env bun

/**
 * Canonical dev linker for the `gjc` CLI.
 *
 * Makes the global `gjc` command run THIS checkout's TypeScript source
 * (`packages/coding-agent/src/cli.ts`) instead of a compiled binary or a
 * published npm install. Running from source is the only mode that can
 * dynamically load `@gajae-code/natives` for skills — a `bun build --compile`
 * standalone binary cannot. If you don't need that, `--binary` links this
 * checkout's compiled `dist/gjc` instead (build it first with
 * `bun run --cwd=packages/coding-agent build`).
 *
 * Usage:
 *   bun scripts/dev-link.ts            # link `gjc` -> src/cli.ts on PATH
 *   bun scripts/dev-link.ts --binary   # link `gjc` -> dist/gjc compiled binary
 *   bun scripts/dev-link.ts --check    # doctor: fail if `gjc` has drifted
 *   bun scripts/dev-link.ts --worktree # doctor: node_modules / native addon readiness
 *
 * Env:
 *   GJC_DEV_LINK_DIR   override the target bin dir (default ~/.local/bin)
 */

import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { findForeignWorkspaceLinks, formatWorktreeReport, inspectWorktree } from "./worktree-deps";

const repoRoot = path.join(import.meta.dir, "..");
const cliSource = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");
const cliSourceReal = realpath(cliSource) ?? cliSource;
const binarySource = path.join(repoRoot, "packages", "coding-agent", "dist", "gjc");
const HOME = os.homedir();
const targetDir = process.env.GJC_DEV_LINK_DIR ?? path.join(HOME, ".local", "bin");
const BUN_SHIM_VERSION = 5478;
const MAX_BUN_SHIM_METADATA_BYTES = 64 * 1024;
const MAX_BUN_SHIM_EXECUTABLE_BYTES = 1024 * 1024;
const EXPECTED_WORKSPACE_WRAPPER = ':; f="$0"; while [ -L "$f" ]; do d=`dirname "$f"`; l=`readlink "$f"`; if [ "${l#/}" = "$l" ]; then l="$d/$l"; fi; f="$l"; done; unset BUN_OPTIONS BUN_INSPECT_PRELOAD; exec bun --config=/dev/null --no-env-file "`dirname "$f"`/gjc.js" "$@" #\r\n@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "BUN_OPTIONS="\r\nset "BUN_INSPECT_PRELOAD="\r\nfor %%B in (bun.exe) do set "GJC_BUN=%%~$PATH:B"\r\nif not defined GJC_BUN goto :gjc_missing_bun\r\n"%GJC_BUN%" --config="%~dp0empty-bunfig.toml" --no-env-file "%~dp0gjc.js" %*\r\nexit /b %ERRORLEVEL%\r\n\r\n:gjc_missing_bun\r\n>&2 echo gjc: bun.exe was not found on PATH.\r\nexit /b 127\r\n';
const RECEIPT_VERSION = 1;

function realpath(p: string): string | null {
	try {
		return fs.realpathSync(p);
	} catch {
		return null;
	}
}

/** Does the symlink/file exist (without following the link)? */
function lexists(p: string): boolean {
	try {
		fs.lstatSync(p);
		return true;
	} catch {
		return false;
	}
}

function writeOwnershipReceipt(target: string, root: string, alias: string, source: string): void {
	const parent = path.dirname(target);
	const identity = fs.lstatSync(target);
	const body = {
		version: RECEIPT_VERSION,
		alias,
		target,
		root,
		source,
		parent,
		identity: { dev: String((identity as fs.Stats).dev), ino: String((identity as fs.Stats).ino) },
	};
	const auth = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	const receipt = `${target}.gjc-managed.json`;
	if (lexists(receipt)) {
		const existing = fs.readFileSync(receipt, "utf8");
		if (existing !== JSON.stringify({ ...body, auth }) + "\n") throw new Error(`Refusing to overwrite foreign ownership receipt: ${receipt}`);
		return;
	}
	const fd = fs.openSync(receipt, "wx", 0o600);
	try { fs.writeFileSync(fd, JSON.stringify({ ...body, auth }) + "\n"); } finally { fs.closeSync(fd); }
}

function readOwnershipReceipt(target: string, root: string, alias: string): { identity?: { dev?: string; ino?: string } } | null {
	try {
		const raw = JSON.parse(fs.readFileSync(`${target}.gjc-managed.json`, "utf8"));
		const body = { version: RECEIPT_VERSION, alias, target, root, source: raw.source, parent: raw.parent, identity: raw.identity };
		const matches = raw.version === RECEIPT_VERSION && raw.alias === alias && raw.target === target && raw.root === root &&
			raw.parent === path.dirname(target) && raw.auth === createHash("sha256").update(JSON.stringify(body)).digest("hex");
		return matches ? raw : null;
	} catch {
		return null;
	}
}

/**
 * The receipt binds the link by inode. Its recorded st_dev is not compared: macOS APFS hands the same
 * volume a different st_dev after a reboot, which made every existing receipt look foreign (#5990).
 * The volume is re-derived instead: the link must sit on the same device as its parent directory now.
 */
function hasTrustedOwnershipReceipt(target: string, root: string, alias: string): boolean {
	const receipt = readOwnershipReceipt(target, root, alias);
	if (receipt === null) return false;
	try {
		const current = fs.lstatSync(target);
		const parent = fs.lstatSync(path.dirname(target));
		return receipt.identity?.ino === String(current.ino) && current.dev === parent.dev;
	} catch {
		return false;
	}
}

/** A receipt left after its link was removed by hand is ours when it names this checkout, alias and path. */
function isOwnOrphanReceipt(target: string, root: string, alias: string): boolean {
	return !lexists(target) && readOwnershipReceipt(target, root, alias) !== null;
}

export function commandExtensions(platform = process.platform, pathext = process.env.PATHEXT): string[] {
	if (platform !== "win32") return [""];
	const values = (pathext ?? ".COM;.EXE;.BAT;.CMD")
		.split(";")
		.map(value => value.trim())
		.filter(Boolean)
		.map(value => (value.startsWith(".") ? value : `.${value}`));
	if (values.length === 0) return [".COM", ".EXE", ".BAT", ".CMD"];
	const seen = new Set<string>();
	return values.filter(value => {
		const key = value.toLowerCase();
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export function pathDirs(envPath = process.env.PATH ?? "", platform = process.platform): string[] {
	return envPath.split(platform === "win32" ? ";" : ":").filter(Boolean);
}

function isOnPath(dir: string): boolean {
	const want = realpath(dir) ?? dir;
	return pathDirs().some(entry => (realpath(entry) ?? entry) === want);
}

export interface GjcHit {
	dir: string;
	file: string;
	real: string | null;
}

/** All `gjc` entries on PATH, in shell resolution order (first wins). */
export function findGjcOnPath(
	envPath = process.env.PATH ?? "",
	platform = process.platform,
	pathext = process.env.PATHEXT,
): GjcHit[] {
	const hits: GjcHit[] = [];
	const seen = new Set<string>();
	for (const dir of pathDirs(envPath, platform)) {
		for (const extension of commandExtensions(platform, pathext)) {
			const file = path.join(dir, `gjc${extension}`);
			const key = platform === "win32" ? file.toLowerCase() : file;
			if (seen.has(key) || !lexists(file)) continue;
			seen.add(key);
			hits.push({ dir, file, real: realpath(file) });
		}
	}
	return hits;
}

function sameWindowsPath(left: string, right: string): boolean {
	return left.replaceAll("/", "\\").toLowerCase() === right.replaceAll("/", "\\").toLowerCase();
}

interface BunShimMetadata {
	target: string;
	command: string;
	flags: number;
}

function resolveWindowsShimTarget(target: string): string {
	if (!target.toLowerCase().endsWith(".js")) return target;
	const cmd = `${target.slice(0, -3)}.cmd`;
	return fs.existsSync(cmd) ? cmd : target;
}

function decodeBunShimMetadata(metadata: Buffer): BunShimMetadata | null {
	if (metadata.length < 14 || metadata.length > MAX_BUN_SHIM_METADATA_BYTES || metadata.length % 2 !== 0) return null;
	const flags = metadata.readUInt16LE(metadata.length - 2);
	if ((flags >> 3) !== BUN_SHIM_VERSION || (flags & 0b100) === 0) return null;
	const lengthsStart = metadata.length - 10;
	const binPathByteLength = metadata.readUInt32LE(lengthsStart);
	const argByteLength = metadata.readUInt32LE(lengthsStart + 4);
	if (
		binPathByteLength % 2 !== 0 ||
		argByteLength === 0 ||
		argByteLength % 2 !== 0 ||
		binPathByteLength + argByteLength + 14 !== metadata.length
	) {
		return null;
	}
	const framingStart = binPathByteLength;
	const commandStart = framingStart + 4;
	if (metadata.readUInt16LE(framingStart) !== 0x22 || metadata.readUInt16LE(framingStart + 2) !== 0) return null;
	try {
		const target = metadata.subarray(0, framingStart).toString("utf16le");
		const command = metadata.subarray(commandStart, lengthsStart).toString("utf16le");
		return { target, command, flags };
	} catch {
		return null;
	}
}

/**
 * Bun's Windows shim encoder stores the parsed shebang launcher (with its trailing space)
 * and flag bits. Mirror `WinShimShebang::parse` and `parse_from_bin_path` so acceptance
 * is tied to the current workspace wrapper content rather than a hardcoded launcher that
 * silently drifts.
 */
function expectedWindowsShimForLauncher(
	launcher: string,
	isNodeOrBun: boolean,
): { command: string; flags: number } {
	const isNode = launcher.startsWith("node") && (launcher.length === 4 || launcher[4] === " ");
	const flags = (BUN_SHIM_VERSION << 3) | (isNodeOrBun ? 0b001 : 0) | (isNode ? 0b010 : 0) | 0b100;
	return { command: `${launcher} `, flags };
}

function expectedWindowsShimFromPath(wrapperPath: string): { command: string; flags: number } | null {
	const filename = wrapperPath.slice(Math.max(wrapperPath.lastIndexOf("/"), wrapperPath.lastIndexOf("\\")) + 1);
	const dot = filename.lastIndexOf(".");
	if (dot <= 0) return null;
	switch (filename.slice(dot)) {
		case ".js":
		case ".mjs":
		case ".cjs":
		case ".jsx":
		case ".ts":
		case ".cts":
		case ".mts":
		case ".tsx":
		case ".sh":
			return expectedWindowsShimForLauncher("bun run", true);
		case ".cmd":
		case ".bat":
			return expectedWindowsShimForLauncher("cmd /c", false);
		case ".ps1":
			return expectedWindowsShimForLauncher("powershell -ExecutionPolicy Bypass -File", false);
		default:
			return null;
	}
}

function expectedWindowsShimShebang(
	wrapperContent: string,
	wrapperPath: string,
): { command: string; flags: number } | null {
	const contents = Buffer.from(wrapperContent, "utf8").subarray(0, 32768);
	if (contents.length < 3 || contents[0] !== 0x23 || contents[1] !== 0x21) {
		return expectedWindowsShimFromPath(wrapperPath);
	}
	const newline = contents.indexOf(0x0a);
	if (newline === -1) return expectedWindowsShimFromPath(wrapperPath);
	const lineEnd = newline > 0 && contents[newline - 1] === 0x0d ? newline - 1 : newline;
	const line = contents.subarray(2, lineEnd);
	let index = 0;
	while (index < line.length && line[index] === 0x20) index++;
	const firstStart = index;
	while (index < line.length && line[index] !== 0x20) index++;
	const first = line.subarray(firstStart, index);
	if (first.length === 0) return expectedWindowsShimFromPath(wrapperPath);
	let launcher = line;
	let isNodeOrBun = false;
	if (first.equals(Buffer.from("/usr/bin/env")) || first.equals(Buffer.from("/bin/env"))) {
		while (index < line.length && line[index] === 0x20) index++;
		launcher = line.subarray(index);
		const programStart = index;
		while (index < line.length && line[index] !== 0x20) index++;
		const program = line.subarray(programStart, index);
		if (program.length === 0) return expectedWindowsShimFromPath(wrapperPath);
		isNodeOrBun = program.equals(Buffer.from("bun")) || program.equals(Buffer.from("node"));
	}
	return expectedWindowsShimForLauncher(launcher.toString("utf8"), isNodeOrBun);
}

function readBoundedFile(file: string, maxBytes: number): Buffer | null {
	let descriptor: number | undefined;
	try {
		descriptor = fs.openSync(file, "r");
		const stat = fs.fstatSync(descriptor);
		if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
		const result = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < result.length) {
			const read = fs.readSync(descriptor, result, offset, result.length - offset, offset);
			if (read === 0) return null;
			offset += read;
		}
		const overflow = Buffer.alloc(1);
		if (fs.readSync(descriptor, overflow, 0, 1, offset) !== 0) return null;
		return result;
	} catch {
		return null;
	} finally {
		if (descriptor !== undefined) fs.closeSync(descriptor);
	}
}

function fileContainsBytes(file: string, needle: Buffer): boolean {
	let descriptor: number | undefined;
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile() || stat.size < needle.length) return false;
		descriptor = fs.openSync(file, "r");
		const chunkBytes = 64 * 1024;
		const buffer = Buffer.alloc(chunkBytes + needle.length - 1);
		let overlap = 0;
		let position = 0;
		while (position < stat.size) {
			const read = fs.readSync(descriptor, buffer, overlap, chunkBytes, position);
			if (read === 0) return false;
			const total = overlap + read;
			if (buffer.subarray(0, total).indexOf(needle) !== -1) return true;
			overlap = Math.min(needle.length - 1, total);
			buffer.copy(buffer, 0, total - overlap, total);
			position += read;
		}
		return false;
	} catch {
		return false;
	} finally {
		if (descriptor !== undefined) fs.closeSync(descriptor);
	}
}

function isCompletePortableExecutable(file: Buffer): boolean {
	if (file.length < 0x40 || file[0] !== 0x4d || file[1] !== 0x5a) return false;
	const peOffset = file.readUInt32LE(0x3c);
	if (peOffset + 24 > file.length || file.toString("ascii", peOffset, peOffset + 4) !== "PE\0\0") return false;
	const sectionCount = file.readUInt16LE(peOffset + 6);
	const optionalHeaderBytes = file.readUInt16LE(peOffset + 20);
	if (sectionCount === 0 || sectionCount > 96) return false;
	const sectionTable = peOffset + 24 + optionalHeaderBytes;
	if (sectionTable + sectionCount * 40 > file.length) return false;
	let imageEnd = sectionTable + sectionCount * 40;
	for (let index = 0; index < sectionCount; index++) {
		const section = sectionTable + index * 40;
		const rawBytes = file.readUInt32LE(section + 16);
		const rawOffset = file.readUInt32LE(section + 20);
		if (rawOffset > file.length || rawBytes > file.length - rawOffset) return false;
		imageEnd = Math.max(imageEnd, rawOffset + rawBytes);
	}
	return imageEnd === file.length;
}

function isBunEmbeddedWindowsShim(file: string, bunExecutable: string): boolean {
	const shim = readBoundedFile(file, MAX_BUN_SHIM_EXECUTABLE_BYTES);
	return shim !== null && isCompletePortableExecutable(shim) && fileContainsBytes(bunExecutable, shim);
}

/**
 * Bun's Windows shim is a PE beside `<name>.bunx`. The latter is a bounded,
 * versioned UTF-16LE record; accepting the PE requires every local binding
 * below, never merely a successful command invocation.
 */
export function isLocalWindowsBunShim(file: string, root = repoRoot, bunExecutable = process.execPath): boolean {
	const expectedShim = path.join(root, "node_modules", ".bin", "gjc.exe");
	if (!sameWindowsPath(file, expectedShim)) return false;
	if (!isBunEmbeddedWindowsShim(expectedShim, bunExecutable)) return false;
	const metadata = readBoundedFile(`${expectedShim.slice(0, -4)}.bunx`, MAX_BUN_SHIM_METADATA_BYTES);
	const decoded = metadata ? decodeBunShimMetadata(metadata) : null;
	if (!decoded) return false;

	const packageRoot = path.join(root, "packages", "coding-agent");
	const packageManifest = path.join(packageRoot, "package.json");
	let resolvedCli: string;
	let encodedTarget: string;
	let wrapper: string;
	let wrapperContent: string;
	try {
		const manifest: unknown = JSON.parse(fs.readFileSync(packageManifest, "utf8"));
		if (
			typeof manifest !== "object" ||
			manifest === null ||
			!("bin" in manifest) ||
			typeof manifest.bin !== "object" ||
			manifest.bin === null ||
			!("gjc" in manifest.bin) ||
			manifest.bin.gjc !== "bin/gjc.js"
		) {
			return false;
		}
		resolvedCli = Bun.resolveSync("@gajae-code/coding-agent/cli", root);
		wrapper = resolveWindowsShimTarget(path.join(packageRoot, manifest.bin.gjc));
		encodedTarget = resolveWindowsShimTarget(path.join(root, "node_modules", ...decoded.target.split(/[\\/]+/)));
		wrapperContent = fs.readFileSync(wrapper, "utf8");
	} catch {
		return false;
	}
	const expectedShebang = expectedWindowsShimShebang(wrapperContent, wrapper);
	if (!expectedShebang) return false;
	return (
		decoded.flags === expectedShebang.flags &&
		decoded.command === expectedShebang.command &&
		realpath(encodedTarget) === realpath(wrapper) &&
		wrapperContent === EXPECTED_WORKSPACE_WRAPPER &&
		realpath(resolvedCli) === realpath(path.join(packageRoot, "src", "cli.ts"))
	);
}

function describe(real: string | null): string {
	if (!real) return "broken symlink / unresolved";
	if (real === cliSourceReal) return "workspace source (cli.ts) — OK";
	if (real === realpath(binarySource)) return "workspace compiled binary (dist/gjc) — OK";
	if (/[/\\]dist[/\\]/.test(real)) return `compiled binary: ${real}`;
	if (real.includes("$bunfs")) return `compiled binary (bunfs): ${real}`;
	if (real.includes(`${path.sep}node_modules${path.sep}gajae-code${path.sep}`)) return `published wrapper: ${real}`;
	return real;
}

export function smokeTest(gjcPath: string): { ok: boolean; output: string } {
	const res = Bun.spawnSync([gjcPath, "--smoke-test"], { stdout: "pipe", stderr: "pipe" });
	const output = `${res.stdout.toString()}${res.stderr.toString()}`.trim();
	return { ok: res.exitCode === 0 && output.includes("smoke-test: ok"), output };
}

export function isApprovedWorkspaceSource(
	file: string,
	real: string | null,
	root = repoRoot,
	platform = process.platform,
	bunExecutable = process.execPath,
): boolean {
	const source = path.join(root, "packages", "coding-agent", "src", "cli.ts");
	const binary = realpath(path.join(root, "packages", "coding-agent", "dist", "gjc"));
	return (
		real === (realpath(source) ?? source) ||
		(real !== null && real === binary) ||
		(platform === "win32" && isLocalWindowsBunShim(file, root, bunExecutable))
	);
}

export function isRemovableWorkspaceShadow(hit: GjcHit, root = repoRoot): boolean {
	const repoBinShadow = path.join(root, "node_modules", ".bin", "gjc");
	if (hit.file === repoBinShadow) return true;
	if (!hit.real) return false;
	const repoBinShadowReal = realpath(repoBinShadow);
	const workspaceWrapperReals = ["gjc.js", "gjc.cmd"]
		.map(name => realpath(path.join(root, "packages", "coding-agent", "bin", name)))
		.filter((value): value is string => value !== null);
	return hit.real === repoBinShadowReal || workspaceWrapperReals.includes(hit.real);
}

function isApprovedSource(winner: GjcHit): boolean {
	return isApprovedWorkspaceSource(winner.file, winner.real);
}

function assertResolvedGjcMatchesTarget(winner: GjcHit | undefined, expectedReal: string): void {
	if (!winner || winner.real === expectedReal) return;
	console.error("");
	console.error("✗ Linked, but `gjc` still resolves to a different command earlier on PATH.");
	console.error(`  Resolved: ${winner.file}`);
	console.error(`       -> ${describe(winner.real)}`);
	console.error(`  Expected target: ${expectedReal}`);
	console.error(`  The managed link was created at: ${path.join(targetDir, "gjc")}`);
	console.error("  Move the managed link directory earlier on PATH or remove the shadowing command.");
	process.exit(1);
}

function assertWorkspaceLinksLocal(): void {
	// Shared with the test preload's dependency probe so the doctor and an actual
	// `bun test` run agree on what counts as a usable install.
	const stale = findForeignWorkspaceLinks(repoRoot);
	if (stale.length === 0) return;
	console.error("✗ Workspace symlinks point outside this checkout (stale cross-worktree install):");
	for (const { link, target } of stale) {
		console.error(`    ${link}`);
		console.error(`      -> ${target}`);
	}
	console.error("  Fix: rm -rf node_modules/@gajae-code && bun install");
	process.exit(1);
}

function assertSourceExists(): void {
	if (fs.existsSync(cliSource)) return;
	console.error(`✗ Cannot find CLI source at ${cliSource}`);
	console.error("  Run this from the gajae-code checkout.");
	process.exit(1);
}

function worktreeCheck(): never {
	// A checkout whose workspace links point into another worktree resolves, but
	// against the wrong sources; report it like `--check` instead of a false green.
	assertWorkspaceLinksLocal();
	const report = inspectWorktree(repoRoot);
	const write = report.ok ? console.log : console.error;
	write(formatWorktreeReport(report));
	process.exit(report.ok ? 0 : 1);
}

function check(): never {
	assertSourceExists();
	assertWorkspaceLinksLocal();
	const hits = findGjcOnPath();
	if (hits.length === 0) {
		console.error("✗ `gjc` is not on PATH.");
		console.error("  Fix: bun run dev:link");
		process.exit(1);
	}
	const winner = hits[0];
	console.log(`gjc resolves to: ${winner.file}`);
	console.log(`            -> ${describe(winner.real)}`);
	if (!isApprovedSource(winner)) {
		console.error("");
		console.error("✗ `gjc` is NOT this checkout's source or dist binary — it has drifted.");
		console.error(`  Expected: ${cliSourceReal}`);
		console.error("  Fix: bun run dev:link");
		process.exit(1);
	}
	const smoke = smokeTest(winner.file);
	if (!smoke.ok) {
		console.error("");
		console.error("✗ `gjc --smoke-test` failed (natives/worker did not load):");
		console.error(smoke.output.replace(/^/gm, "  "));
		console.error("  Fix: bun run dev:link  (and rebuild natives if needed: bun run build:native)");
		process.exit(1);
	}
	console.log("✓ gjc runs this checkout and natives load (smoke-test: ok).");
	process.exit(0);
}

function link(binary: boolean): never {
	assertSourceExists();
	assertWorkspaceLinksLocal();
	if (process.platform === "win32") {
		console.error("dev:link targets Unix-like systems (symlink into ~/.local/bin).");
		console.error("On Windows, install the dev CLI with Bun instead:");
		console.error("  bun --cwd=packages/coding-agent link");
		process.exit(1);
	}
	if (binary && !fs.existsSync(binarySource)) {
		console.error(`✗ Compiled binary not found at ${binarySource}`);
		console.error("  Build it first: bun run --cwd=packages/coding-agent build");
		process.exit(1);
	}
	const linkSource = binary ? binarySource : cliSource;
	const linkSourceReal = realpath(linkSource) ?? linkSource;
	fs.mkdirSync(targetDir, { recursive: true });
	const target = path.join(targetDir, "gjc");
	const aliasTarget = path.join(targetDir, "가재씨");
	// Preflight BOTH managed links before mutating either. A foreign or stale
	// alias must abort the whole command up front: if it were validated only
	// after the primary `gjc` link was already replaced, a failing alias would
	// leave the installation half-updated.
	const assertReplaceable = (linkPath: string, name: string): void => {
		if (!lexists(linkPath)) {
			if (!lexists(`${linkPath}.gjc-managed.json`) || isOwnOrphanReceipt(linkPath, repoRoot, name)) return;
			console.error(`✗ Refusing to replace foreign ownership receipt ${linkPath}.gjc-managed.json`);
			process.exit(1);
		}
		const existing = realpath(linkPath);
		if (!hasTrustedOwnershipReceipt(linkPath, repoRoot, name) || !existing || (existing !== cliSourceReal && existing !== realpath(binarySource))) {
			console.error(`✗ Refusing to replace foreign or unknown ${linkPath}`);
			process.exit(1);
		}
	};
	assertReplaceable(target, "gjc");
	assertReplaceable(aliasTarget, "가재씨");

	const installLink = (linkPath: string, name: string): void => {
		// Preflight vouched for both the link and its receipt, or for an orphan receipt of ours.
		if (lexists(linkPath)) fs.rmSync(linkPath, { force: true });
		if (lexists(`${linkPath}.gjc-managed.json`)) fs.rmSync(`${linkPath}.gjc-managed.json`, { force: true });
		fs.symlinkSync(linkSource, linkPath);
		writeOwnershipReceipt(linkPath, repoRoot, name, linkSourceReal);
		console.log(`✓ Linked ${linkPath} -> ${linkSource}`);
	};
	installLink(target, "gjc");
	installLink(aliasTarget, "가재씨");
	if (!isOnPath(targetDir)) {
		console.warn(`! ${targetDir} is not on your PATH — add it so \`gjc\` resolves:`);
		console.warn(`    export PATH="${targetDir}:$PATH"`);
	}
	for (const hit of findGjcOnPath()) {
		if (hit.file === target) break;
		if (hit.real === linkSourceReal) continue;
		if (isRemovableWorkspaceShadow(hit)) {
			fs.rmSync(hit.file, { force: true });
			console.log(`✓ Removed workspace shadow: ${hit.file}`);
			continue;
		}
		console.warn("");
		console.warn(`! A different \`gjc\` shadows the dev link (earlier on PATH): ${hit.file}`);
		console.warn(`    -> ${describe(hit.real)}`);
		console.warn(`    Remove it: rm "${hit.file}"`);
	}
	const winner = findGjcOnPath()[0];
	assertResolvedGjcMatchesTarget(winner, linkSourceReal);
	const smoke = smokeTest(winner?.file ?? target);
	if (!smoke.ok) {
		console.error("");
		console.error("✗ Linked, but `gjc --smoke-test` failed (natives/worker did not load):");
		console.error(smoke.output.replace(/^/gm, "  "));
		console.error("  Try rebuilding natives: bun run build:native");
		process.exit(1);
	}
	console.log(
		`✓ smoke-test: ok — \`gjc\` runs this checkout's ${binary ? "compiled binary" : "source"} with natives loaded.`,
	);
	process.exit(0);
}

if (import.meta.main) {
	if (process.argv.includes("--worktree")) worktreeCheck();
	else if (process.argv.includes("--check")) check();
	else link(process.argv.includes("--binary"));
}
