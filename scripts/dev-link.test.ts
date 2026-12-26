import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	commandExtensions,
	findGjcOnPath,
	isApprovedWorkspaceSource,
	isRemovableWorkspaceShadow,
	isLocalWindowsBunShim,
	pathDirs,
	smokeTest,
} from "./dev-link";
import { WORKTREE_SETUP_COMMAND } from "./worktree-deps";

const tempRoots: string[] = [];
const shimFlags = (5478 << 3) | 0b100;
const shimCommand = "cmd /c ";

async function makeExecutable(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, content);
	await fs.chmod(file, 0o755);
}

function bunMetadata(
	target = "@gajae-code\\coding-agent\\bin\\gjc.js",
	command = shimCommand,
	flags = shimFlags,
): Buffer {
	const pathBytes = Buffer.from(target, "utf16le");
	const framing = Buffer.from('"\0', "utf16le");
	const shebang = Buffer.from(command, "utf16le");
	const lengths = Buffer.alloc(8);
	lengths.writeUInt32LE(pathBytes.length, 0);
	lengths.writeUInt32LE(shebang.length, 4);
	const flagBytes = Buffer.alloc(2);
	flagBytes.writeUInt16LE(flags, 0);
	return Buffer.concat([pathBytes, framing, shebang, lengths, flagBytes]);
}

function windowsShimExecutable(): Buffer {
	const executable = Buffer.alloc(0x200);
	executable.write("MZ", 0);
	executable.writeUInt32LE(0x80, 0x3c);
	executable.write("PE\0\0", 0x80);
	executable.writeUInt16LE(1, 0x86);
	executable.writeUInt16LE(0, 0x94);
	executable.writeUInt32LE(0x140, 0x98 + 16);
	executable.writeUInt32LE(0xc0, 0x98 + 20);
	return executable;
}

function fixtureBun(root: string): string {
	return path.join(root, "bun.exe");
}

function isFixtureShim(file: string, root: string): boolean {
	return isLocalWindowsBunShim(file, root, fixtureBun(root));
}

function isFixtureSource(file: string, real: string | null, root: string, platform: NodeJS.Platform): boolean {
	return isApprovedWorkspaceSource(file, real, root, platform, fixtureBun(root));
}

async function workspaceFixture(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-dev-link-windows-"));
	tempRoots.push(root);
	const packageRoot = path.join(root, "packages", "coding-agent");
	await fs.mkdir(path.join(packageRoot, "bin"), { recursive: true });
	await fs.mkdir(path.join(packageRoot, "src"), { recursive: true });
	await Bun.write(
		path.join(packageRoot, "package.json"),
		JSON.stringify({ bin: { gjc: "bin/gjc.js" }, exports: { "./cli": "./src/cli.ts" } }),
	);
	await Bun.write(
		path.join(packageRoot, "bin", "gjc.cmd"),
		':; f="$0"; while [ -L "$f" ]; do d=`dirname "$f"`; l=`readlink "$f"`; if [ "${l#/}" = "$l" ]; then l="$d/$l"; fi; f="$l"; done; unset BUN_OPTIONS BUN_INSPECT_PRELOAD; exec bun --config=/dev/null --no-env-file "`dirname "$f"`/gjc.js" "$@" #\r\n@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "BUN_OPTIONS="\r\nset "BUN_INSPECT_PRELOAD="\r\nfor %%B in (bun.exe) do set "GJC_BUN=%%~$PATH:B"\r\nif not defined GJC_BUN goto :gjc_missing_bun\r\n"%GJC_BUN%" --config="%~dp0empty-bunfig.toml" --no-env-file "%~dp0gjc.js" %*\r\nexit /b %ERRORLEVEL%\r\n\r\n:gjc_missing_bun\r\n>&2 echo gjc: bun.exe was not found on PATH.\r\nexit /b 127\r\n',
	);
	await Bun.write(path.join(packageRoot, "src", "cli.ts"), "export {};\n");
	await fs.mkdir(path.join(root, "node_modules", "@gajae-code"), { recursive: true });
	await fs.symlink(packageRoot, path.join(root, "node_modules", "@gajae-code", "coding-agent"), "dir");
	await fs.mkdir(path.join(root, "node_modules", ".bin"), { recursive: true });
	await Bun.write(path.join(root, "node_modules", ".bin", "gjc.exe"), windowsShimExecutable());
	await Bun.write(path.join(root, "node_modules", ".bin", "gjc.bunx"), bunMetadata());
	await Bun.write(fixtureBun(root), Buffer.concat([Buffer.from("bun-runtime"), windowsShimExecutable(), Buffer.from("tail")]));
	return root;
}

afterEach(async () => {
	await Promise.all(tempRoots.splice(0).map(root => fs.rm(root, { force: true, recursive: true })));
});

describe("dev:link command discovery", () => {
	test("uses Windows PATH directory order and PATHEXT order with case-insensitive deduplication", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-dev-link-path-"));
		tempRoots.push(root);
		const first = path.join(root, "first");
		const second = path.join(root, "second");
		await makeExecutable(path.join(first, "gjc.CMD"), "");
		await makeExecutable(path.join(first, "gjc.exe"), "");
		await makeExecutable(path.join(second, "gjc.exe"), "");
		expect(pathDirs(`${first};${second}`, "win32")).toEqual([first, second]);
		expect(commandExtensions("win32", ".CMD;.exe;.CMD;.EXE")).toEqual([".CMD", ".exe"]);
		expect(findGjcOnPath(`${first};${second}`, "win32", ".CMD;.exe;.CMD;.EXE").map(hit => hit.file)).toEqual([
			path.join(first, "gjc.CMD"),
			path.join(first, "gjc.exe"),
			path.join(second, "gjc.exe"),
		]);
	});

	test("uses the documented Windows PATHEXT fallback and keeps Unix extensionless", () => {
		expect(commandExtensions("win32", "")).toEqual([".COM", ".EXE", ".BAT", ".CMD"]);
		expect(commandExtensions("linux", ".EXE")).toEqual([""]);
	});
});
describe("dev:link workspace shadow cleanup", () => {
	test("accepts only launchers resolving to this checkout wrapper", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-dev-link-shadow-provenance-"));
		tempRoots.push(root);
		const wrapper = path.join(root, "packages", "coding-agent", "bin", "gjc.cmd");
		const repoBinShadow = path.join(root, "node_modules", ".bin", "gjc");
		const bunGlobalShadow = path.join(root, "bun-bin", "gjc");
		const foreignShadow = path.join(root, "foreign-bin", "gjc");
		await makeExecutable(wrapper, "#!/usr/bin/env bun\n");
		await fs.mkdir(path.dirname(repoBinShadow), { recursive: true });
		await fs.mkdir(path.dirname(bunGlobalShadow), { recursive: true });
		await makeExecutable(foreignShadow, "#!/usr/bin/env bun\n");
		await fs.symlink(wrapper, repoBinShadow);
		await fs.symlink(wrapper, bunGlobalShadow);

		expect(isRemovableWorkspaceShadow({ dir: path.dirname(repoBinShadow), file: repoBinShadow, real: wrapper }, root)).toBe(
			true,
		);
		expect(
			isRemovableWorkspaceShadow({ dir: path.dirname(bunGlobalShadow), file: bunGlobalShadow, real: wrapper }, root),
		).toBe(true);
		expect(
			isRemovableWorkspaceShadow({ dir: path.dirname(foreignShadow), file: foreignShadow, real: foreignShadow }, root),
		).toBe(false);
	});
});

describe.skipIf(process.platform === "win32")("dev:link Windows Bun workspace shim provenance", () => {
	test("accepts a direct canonical source link and the exact valid Bun workspace shim", async () => {
		const root = await workspaceFixture();
		const source = path.join(root, "packages", "coding-agent", "src", "cli.ts");
		const shim = path.join(root, "node_modules", ".bin", "gjc.exe");
		expect(isFixtureSource("ignored", source, root, "win32")).toBe(true);
		expect(isFixtureShim(shim, root)).toBe(true);
		expect(isFixtureSource(shim, null, root, "win32")).toBe(true);
	});

	test("rejects the legacy launcher that invoked bare bun from the caller cwd", async () => {
		const root = await workspaceFixture();
		const shim = path.join(root, "node_modules", ".bin", "gjc.exe");
		await Bun.write(
			path.join(root, "packages", "coding-agent", "bin", "gjc.cmd"),
			':; f="$0"; while [ -L "$f" ]; do d=`dirname "$f"`; l=`readlink "$f"`; if [ "${l#/}" = "$l" ]; then l="$d/$l"; fi; f="$l"; done; exec bun --config=/dev/null --no-env-file "`dirname "$f"`/gjc.js" "$@" #\r\n@echo off\r\nbun --config="%~dp0empty-bunfig.toml" --no-env-file "%~dp0gjc.js" %*\r\nexit /b %ERRORLEVEL%\r\n',
		);
		expect(isFixtureShim(shim, root)).toBe(false);
	});

	test("keeps smoke health independent from accepted provenance", async () => {
		const root = await workspaceFixture();
		const shim = path.join(root, "node_modules", ".bin", "gjc.exe");
		const failedSmoke = path.join(root, "failed-smoke");
		await makeExecutable(failedSmoke, "#!/usr/bin/env sh\necho smoke-test: failed\nexit 1\n");
		expect(isFixtureSource(shim, null, root, "win32")).toBe(true);
		expect(smokeTest(failedSmoke).ok).toBe(false);
	});

	test("fails closed for missing, corrupt, foreign, or substituted shim metadata", async () => {
		const root = await workspaceFixture();
		const shim = path.join(root, "node_modules", ".bin", "gjc.exe");
		const metadata = path.join(root, "node_modules", ".bin", "gjc.bunx");
		await fs.rm(metadata);
		expect(isFixtureShim(shim, root)).toBe(false);
		await Bun.write(metadata, Buffer.from("corrupt"));
		expect(isFixtureShim(shim, root)).toBe(false);
		await fs.mkdir(path.join(root, "node_modules", "foreign", "bin"), { recursive: true });
		await Bun.write(path.join(root, "node_modules", "foreign", "bin", "gjc.js"), "#!/usr/bin/env bun\n");
		await Bun.write(metadata, bunMetadata("foreign\\bin\\gjc.js"));
		expect(isFixtureShim(shim, root)).toBe(false);
		await Bun.write(metadata, bunMetadata());
		const trusted = windowsShimExecutable();
		for (const fragment of [
			trusted.subarray(0, 1),
			Buffer.from("MZ"),
			trusted.subarray(0, -1),
			Buffer.concat([trusted, Buffer.from("suffix")]),
			trusted.subarray(32, 96),
		]) {
			await Bun.write(shim, fragment);
			expect(isFixtureShim(shim, root)).toBe(false);
		}

		const substituted = Buffer.from(trusted);
		substituted[0x1f0] = 1;
		Buffer.from("smoke-test: ok").copy(substituted, 0x1d0);
		await Bun.write(shim, substituted);
		expect(isFixtureShim(shim, root)).toBe(false);
		expect(substituted.includes(Buffer.from("smoke-test: ok"))).toBe(true);
	});

	test("rejects inconsistent metadata lengths, trailing bytes, versions, flags, commands, and oversized files", async () => {
		const root = await workspaceFixture();
		const shim = path.join(root, "node_modules", ".bin", "gjc.exe");
		const metadata = path.join(root, "node_modules", ".bin", "gjc.bunx");
		const valid = bunMetadata();

		const badLength = Buffer.from(valid);
		badLength.writeUInt32LE(badLength.readUInt32LE(badLength.length - 6) + 2, badLength.length - 6);
		await Bun.write(metadata, badLength);
		expect(isFixtureShim(shim, root)).toBe(false);

		await Bun.write(metadata, Buffer.concat([valid.subarray(0, -2), Buffer.from([0, 0]), valid.subarray(-2)]));
		expect(isFixtureShim(shim, root)).toBe(false);

		const wrongVersion = Buffer.from(valid);
		wrongVersion.writeUInt16LE((5477 << 3) | 0b100, wrongVersion.length - 2);
		await Bun.write(metadata, wrongVersion);
		expect(isFixtureShim(shim, root)).toBe(false);

		const wrongFlags = Buffer.from(valid);
		wrongFlags.writeUInt16LE((5478 << 3) | 0b111, wrongFlags.length - 2);
		await Bun.write(metadata, wrongFlags);
		expect(isFixtureShim(shim, root)).toBe(false);

		const staleFlags = Buffer.from(valid);
		staleFlags.writeUInt16LE((5478 << 3) | 0b101, staleFlags.length - 2);
		await Bun.write(metadata, staleFlags);
		expect(isFixtureShim(shim, root)).toBe(false);

		await Bun.write(metadata, bunMetadata(undefined, "-S bun --config=/dev/null ", shimFlags));
		expect(isFixtureShim(shim, root)).toBe(false);

		await Bun.write(metadata, bunMetadata(undefined, "node "));
		expect(isFixtureShim(shim, root)).toBe(false);

		await Bun.write(metadata, bunMetadata(undefined, "bun ", (5478 << 3) | 0b101));
		expect(isFixtureShim(shim, root)).toBe(false);

		await Bun.write(metadata, Buffer.alloc(64 * 1024));
		expect(isFixtureShim(shim, root)).toBe(false);
		await Bun.write(metadata, Buffer.alloc(64 * 1024 + 1));
		expect(isFixtureShim(shim, root)).toBe(false);

		await Bun.write(metadata, valid);
		await Bun.write(shim, Buffer.alloc(1024 * 1024 + 1));
		expect(isFixtureShim(shim, root)).toBe(false);
	});

	test("rejects bin and canonical export mismatches", async () => {
		const root = await workspaceFixture();
		const shim = path.join(root, "node_modules", ".bin", "gjc.exe");
		await Bun.write(path.join(root, "packages", "coding-agent", "package.json"), JSON.stringify({ bin: { gjc: "bin/other.js" } }));
		expect(isFixtureShim(shim, root)).toBe(false);
		const exportRoot = await workspaceFixture();
		const exportShim = path.join(exportRoot, "node_modules", ".bin", "gjc.exe");
		await Bun.write(
			path.join(exportRoot, "packages", "coding-agent", "package.json"),
			JSON.stringify({ bin: { gjc: "bin/gjc.js" }, exports: { "./cli": "./src/other.ts" } }),
		);
		await Bun.write(path.join(exportRoot, "packages", "coding-agent", "src", "other.ts"), "export {};\n");
		expect(isFixtureShim(exportShim, exportRoot)).toBe(false);

		const markerRoot = await workspaceFixture();
		const markerShim = path.join(markerRoot, "node_modules", ".bin", "gjc.exe");
		await Bun.write(
			path.join(markerRoot, "packages", "coding-agent", "bin", "gjc.cmd"),
			'#!/usr/bin/env bun\n// from "@gajae-code/coding-agent/cli"\nconsole.log("smoke-test: ok");\n',
		);
		expect(isFixtureShim(markerShim, markerRoot)).toBe(false);
	});

	test("rejects wrong-extension, compiled, and published targets even at an allowlisted path", async () => {
		const root = await workspaceFixture();
		const shim = path.join(root, "node_modules", ".bin", "gjc.exe");
		expect(isFixtureSource(path.join(root, "node_modules", ".bin", "gjc.cmd"), null, root, "win32")).toBe(false);
		expect(isFixtureSource(path.join(root, "dist", "gjc.exe"), path.join(root, "dist", "gjc.exe"), root, "win32")).toBe(false);
		expect(
			isFixtureSource(
				path.join(root, "node_modules", "gajae-code", "bin", "gjc.js"),
				path.join(root, "node_modules", "gajae-code", "bin", "gjc.js"),
				root,
				"win32",
			),
		).toBe(false);
		expect(isFixtureSource(shim, null, root, "linux")).toBe(false);
	});
});

describe("dev:link Windows workspace shim host", () => {
	test.skipIf(process.platform !== "win32")(
		"accepts the real generated workspace shim before downstream repair checks",
		async () => {
			const root = path.join(import.meta.dir, "..");
			const shim = path.join(root, "node_modules", ".bin", "gjc.exe");
			await fs.access(shim);
			expect(isLocalWindowsBunShim(shim, root, process.execPath)).toBe(true);
			expect(isApprovedWorkspaceSource(shim, await fs.realpath(shim), root, "win32", process.execPath)).toBe(true);
			expect(smokeTest(shim).ok).toBe(true);
		},
		30_000,
	);
});

describe("dev:link", () => {
	test("fails --worktree in a checkout with no installed dependencies and names the fix", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-dev-link-worktree-"));
		tempRoots.push(root);
		const scriptsDir = path.join(root, "scripts");
		await fs.mkdir(scriptsDir, { recursive: true });
		await Bun.write(path.join(scriptsDir, "dev-link.ts"), Bun.file(path.join(import.meta.dir, "dev-link.ts")));
		await Bun.write(path.join(scriptsDir, "worktree-deps.ts"), Bun.file(path.join(import.meta.dir, "worktree-deps.ts")));
		await fs.mkdir(path.join(root, "packages", "utils"), { recursive: true });
		await Bun.write(
			path.join(root, "packages", "utils", "package.json"),
			JSON.stringify({ name: "@gajae-code/utils", exports: { ".": "./src/index.ts" } }),
		);

		const result = Bun.spawnSync([process.execPath, path.join(scriptsDir, "dev-link.ts"), "--worktree"], {
			cwd: root,
			stderr: "pipe",
			stdout: "pipe",
		});

		expect(result.exitCode).not.toBe(0);
		const combined = `${result.stdout.toString()}${result.stderr.toString()}`;
		expect(combined).toContain("node_modules:       ABSENT");
		expect(combined).toContain("✗ This checkout cannot run the test suite.");
		expect(combined).toContain(WORKTREE_SETUP_COMMAND);
		expect(combined).toContain("install:dev");
	});

	test.skipIf(process.platform === "win32")("fails when --binary is shadowed by this checkout's source", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-dev-link-mode-shadow-"));
		tempRoots.push(root);
		const fixtureScript = path.join(root, "scripts", "dev-link.ts");
		const source = path.join(root, "packages", "coding-agent", "src", "cli.ts");
		const binary = path.join(root, "packages", "coding-agent", "dist", "gjc");
		const shadowDir = path.join(root, "shadow-bin");
		const targetDir = path.join(root, "managed-bin");
		const smokeFixture = '#!/bin/sh\nif [ "$1" = "--smoke-test" ]; then echo "smoke-test: ok"; fi\n';

		await fs.mkdir(path.dirname(fixtureScript), { recursive: true });
		await Bun.write(fixtureScript, Bun.file(path.join(import.meta.dir, "dev-link.ts")));
		await Bun.write(
			path.join(root, "scripts", "worktree-deps.ts"),
			Bun.file(path.join(import.meta.dir, "worktree-deps.ts")),
		);
		await makeExecutable(source, smokeFixture);
		await makeExecutable(binary, smokeFixture);
		await fs.mkdir(shadowDir, { recursive: true });
		await fs.symlink(source, path.join(shadowDir, "gjc"));

		const result = Bun.spawnSync([process.execPath, fixtureScript, "--binary"], {
			cwd: root,
			env: { ...process.env, GJC_DEV_LINK_DIR: targetDir, PATH: `${shadowDir}:${targetDir}` },
			stderr: "pipe",
			stdout: "pipe",
		});

		expect(result.exitCode).not.toBe(0);
		expect(result.stderr.toString()).toContain("still resolves to a different command earlier on PATH");
		expect(result.stderr.toString()).toContain(path.join(shadowDir, "gjc"));
	});

	test.skipIf(process.platform === "win32")("removes Bun global links that resolve to this checkout wrapper", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-dev-link-bun-shadow-"));
		tempRoots.push(root);
		const shadowDir = path.join(root, "bun-bin");
		const targetDir = path.join(root, "managed-bin");
		const shadow = path.join(shadowDir, "gjc");
		const workspaceWrapper = path.join(import.meta.dir, "..", "packages", "coding-agent", "bin", "gjc.js");
		await fs.mkdir(shadowDir, { recursive: true });
		await fs.symlink(workspaceWrapper, shadow);

		const result = Bun.spawnSync([process.execPath, "scripts/dev-link.ts"], {
			env: { ...process.env, GJC_DEV_LINK_DIR: targetDir, PATH: `${shadowDir}:${targetDir}:${process.env.PATH ?? ""}` },
			stderr: "pipe",
			stdout: "pipe",
		});

		expect(result.stderr.toString()).not.toContain("still resolves to a different command earlier on PATH");
		expect(result.stdout.toString()).toContain(`Removed workspace shadow: ${shadow}`);
		expect(await Bun.file(shadow).exists()).toBe(false);
		expect(await Bun.file(path.join(targetDir, "gjc")).exists()).toBe(true);
	});
	test.skipIf(process.platform === "win32")("refuses a foreign alias without touching the primary gjc link", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-dev-link-alias-preflight-"));
		tempRoots.push(root);
		const targetDir = path.join(root, "managed-bin");
		await fs.mkdir(targetDir, { recursive: true });
		// A foreign alias carries no ownership receipt, so preflight must refuse it.
		await makeExecutable(path.join(targetDir, "가재씨"), "#!/usr/bin/env sh\necho foreign\n");

		const result = Bun.spawnSync([process.execPath, "scripts/dev-link.ts"], {
			env: { ...process.env, GJC_DEV_LINK_DIR: targetDir, PATH: `${targetDir}:${process.env.PATH ?? ""}` },
			stderr: "pipe",
			stdout: "pipe",
		});

		expect(result.exitCode).not.toBe(0);
		expect(result.stderr.toString()).toContain("Refusing to replace foreign or unknown");
		expect(result.stderr.toString()).toContain(path.join(targetDir, "가재씨"));
		// The primary link must NOT have been created: preflight aborts before any mutation.
		expect(await Bun.file(path.join(targetDir, "gjc")).exists()).toBe(false);
		expect(await Bun.file(path.join(targetDir, "gjc.gjc-managed.json")).exists()).toBe(false);
	});
	test.skipIf(process.platform === "win32")("fails when a shadow gjc earlier on PATH would make smoke-test validate the wrong command", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-dev-link-shadow-"));
		tempRoots.push(root);
		const shadowDir = path.join(root, "shadow-bin");
		const targetDir = path.join(root, "managed-bin");
		await makeExecutable(
			path.join(shadowDir, "gjc"),
			`#!/usr/bin/env sh\nif [ "$1" = "--smoke-test" ]; then echo "smoke-test: ok"; exit 0; fi\necho shadow\nexit 0\n`,
		);
		const result = Bun.spawnSync([process.execPath, "scripts/dev-link.ts"], {
			env: { ...process.env, GJC_DEV_LINK_DIR: targetDir, PATH: `${shadowDir}:${targetDir}` },
			stderr: "pipe",
			stdout: "pipe",
		});
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout.toString()).toContain(`Linked ${path.join(targetDir, "gjc")}`);
		expect(result.stderr.toString()).toContain("still resolves to a different command earlier on PATH");
		expect(result.stderr.toString()).toContain(path.join(shadowDir, "gjc"));
	});
});
