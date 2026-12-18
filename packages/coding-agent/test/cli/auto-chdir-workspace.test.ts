import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	resolveAutoChdirWorkspace,
	resolveLegacyAutoChdirResumeCwds,
	resolveLegacyAutoChdirWorkspace,
} from "../../src/cli/auto-chdir-workspace";

async function withSandbox<T>(fn: (sandbox: string) => Promise<T>): Promise<T> {
	const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-auto-chdir-"));
	try {
		return await fn(sandbox);
	} finally {
		await fs.rm(sandbox, { recursive: true, force: true });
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

	it("identifies the former default workspace and includes it only for the private workspace", async () => {
		await withSandbox(async sandbox => {
			const home = path.join(sandbox, "home");
			const homeTmp = path.join(home, "tmp");
			const workspace = path.join(home, ".gjc", "workspace");
			await fs.mkdir(homeTmp, { recursive: true });
			await fs.mkdir(workspace, { recursive: true });

			expect(await resolveLegacyAutoChdirWorkspace(home)).toBe(homeTmp);
			expect(await resolveLegacyAutoChdirResumeCwds(home, workspace)).toEqual([homeTmp]);
			expect(await resolveLegacyAutoChdirResumeCwds(home, homeTmp)).toEqual([]);
			expect(await resolveLegacyAutoChdirResumeCwds(home, path.join(sandbox, "project"))).toEqual([]);
		});
	});
});
