import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getProjectDir, setProjectDir } from "@gajae-code/utils";
import { registerOwnedDeletionRoot, safeRm } from "../../../../scripts/safe-cleanup";
import {
	resolveAutoChdirWorkspace,
	resolveLegacyAutoChdirResumeCwds,
	resolveLegacyAutoChdirWorkspaces,
} from "../../src/cli/auto-chdir-workspace";
import { maybeAutoChdir } from "../../src/main";

async function withSandbox<T>(fn: (sandbox: string) => Promise<T>): Promise<T> {
	const sandbox = path.join(os.tmpdir(), `gjc-auto-chdir-${crypto.randomUUID()}`);
	const forgetGrant = registerOwnedDeletionRoot(sandbox);
	try {
		await fs.mkdir(sandbox);
	} catch (error) {
		forgetGrant();
		throw error;
	}
	try {
		return await fn(sandbox);
	} finally {
		try {
			await safeRm(sandbox, { recursive: true, force: true });
		} finally {
			forgetGrant();
		}
	}
}

describe("resolveAutoChdirWorkspace", () => {
	it("reuses an existing private ~/tmp workspace", async () => {
		await withSandbox(async sandbox => {
			const home = path.join(sandbox, "home");
			const homeTmp = path.join(home, "tmp");
			await fs.mkdir(homeTmp, { recursive: true, mode: 0o700 });
			await fs.chmod(homeTmp, 0o700);

			expect(await resolveAutoChdirWorkspace(home)).toBe(homeTmp);
			await expect(fs.lstat(path.join(home, ".gjc", "workspace"))).rejects.toMatchObject({ code: "ENOENT" });
		});
	});

	it("creates a private per-user workspace under home instead of shared /tmp", async () => {
		await withSandbox(async sandbox => {
			const home = path.join(sandbox, "home");
			await fs.mkdir(home, { recursive: true });

			const target = await resolveAutoChdirWorkspace(home);
			const expected = path.join(home, ".gjc", "workspace");
			expect(target).toBe(expected);
			expect(target).not.toBe("/tmp");
			const stat = await fs.lstat(expected);
			expect(stat.isDirectory()).toBe(true);
			if (process.platform !== "win32") {
				expect(stat.mode & 0o777).toBe(0o700);
				const uid = process.getuid?.();
				if (uid !== undefined) expect(stat.uid).toBe(uid);
			}
		});
	});

	it("falls back to a uid-scoped temporary workspace when the home workspace is unsafe", async () => {
		await withSandbox(async sandbox => {
			const home = path.join(sandbox, "home");
			const temporaryRoot = path.join(sandbox, "tmp");
			await fs.mkdir(path.join(home, ".gjc"), { recursive: true });
			await fs.mkdir(temporaryRoot, { recursive: true });
			await fs.symlink(temporaryRoot, path.join(home, ".gjc", "workspace"));
			const tmpdir = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
			try {
				const target = await resolveAutoChdirWorkspace(home);
				const uid = process.getuid?.() ?? "user";
				expect(target).toBe(path.join(temporaryRoot, `gjc-workspace-${uid}`));
				const stat = await fs.lstat(target!);
				expect(stat.isDirectory()).toBe(true);
				expect(stat.isSymbolicLink()).toBe(false);
				if (process.platform !== "win32") expect(stat.mode & 0o777).toBe(0o700);
			} finally {
				tmpdir.mockRestore();
			}
		});
	});

	it("skips an excluded workspace candidate and falls back to the next safe workspace", async () => {
		await withSandbox(async sandbox => {
			const home = path.join(sandbox, "home");
			const homeTmp = path.join(home, "tmp");
			await fs.mkdir(homeTmp, { recursive: true, mode: 0o700 });
			await fs.chmod(homeTmp, 0o700);

			expect(await resolveAutoChdirWorkspace(home)).toBe(homeTmp);
			expect(await resolveAutoChdirWorkspace(home, [homeTmp])).toBe(path.join(home, ".gjc", "workspace"));
		});
	});

	it("skips a non-traversable ~/tmp and falls back to the private home workspace", async () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		await withSandbox(async sandbox => {
			const home = path.join(sandbox, "home");
			const homeTmp = path.join(home, "tmp");
			await fs.mkdir(homeTmp, { recursive: true });
			await fs.chmod(homeTmp, 0o600);
			try {
				expect(await resolveAutoChdirWorkspace(home)).toBe(path.join(home, ".gjc", "workspace"));
			} finally {
				await fs.chmod(homeTmp, 0o700);
			}
		});
	});

	it("startup auto-chdir skips a non-traversable ~/tmp and enters the private workspace", async () => {
		if (process.platform === "win32" || process.getuid?.() === 0) return;
		await withSandbox(async sandbox => {
			const home = path.join(sandbox, "home");
			const homeTmp = path.join(home, "tmp");
			await fs.mkdir(homeTmp, { recursive: true });
			await fs.chmod(homeTmp, 0o600);
			const originalCwd = process.cwd();
			const originalProjectDir = getProjectDir();
			const homedir = vi.spyOn(os, "homedir").mockReturnValue(home);
			try {
				process.chdir(home);
				setProjectDir(home);
				await maybeAutoChdir({});
				expect(getProjectDir()).toBe(path.join(home, ".gjc", "workspace"));
			} finally {
				homedir.mockRestore();
				process.chdir(originalCwd);
				setProjectDir(originalProjectDir);
				await fs.chmod(homeTmp, 0o700);
			}
		});
	});

	it("identifies the former default workspace and includes every admissible prior scope", async () => {
		await withSandbox(async sandbox => {
			const home = path.join(sandbox, "home");
			const homeTmp = path.join(home, "tmp");
			const workspace = path.join(home, ".gjc", "workspace");
			await fs.mkdir(homeTmp, { recursive: true });
			await fs.mkdir(workspace, { recursive: true });

			const legacyWorkspaces = await resolveLegacyAutoChdirWorkspaces(home);
			expect(legacyWorkspaces).toContain(homeTmp);
			if (process.platform !== "win32") expect(legacyWorkspaces).toContain("/tmp");

			const resumeCwds = await resolveLegacyAutoChdirResumeCwds(home, workspace);
			expect(resumeCwds).toContain(homeTmp);
			if (process.platform !== "win32") expect(resumeCwds).toContain("/tmp");
			expect(await resolveLegacyAutoChdirResumeCwds(home, homeTmp)).toEqual([]);
			expect(await resolveLegacyAutoChdirResumeCwds(home, path.join(sandbox, "project"))).toEqual([]);
		});
	});
});
