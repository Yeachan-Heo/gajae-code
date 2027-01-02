import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveGuiPath } from "../src/gui-path";

const root = path.resolve(import.meta.dir, "../../..");
const environmentEntry = path.join(root, "packages/desktop-host/src/environment.ts");

function pathEntries(value: string | undefined): string[] {
	return (value ?? "").split(":");
}

test("Finder PATH keeps the app bundle first and appends login, hidden-home, and Homebrew directories", async () => {
	await withHomeAsync(async home => {
		const bundle = "/Applications/Gajae Code.app/Contents/MacOS";
		const inherited = `${bundle}:/usr/bin:/bin:/usr/sbin:/sbin`;
		await Bun.write(path.join(home, ".zprofile"), "export PATH=/synthetic/login/bin:/synthetic/login/tools\n");
		const entries = pathEntries(
			resolveGuiPath({ inheritedPath: inherited, home, shell: "/bin/zsh", platform: "darwin" }),
		);
		expect(entries.slice(0, 5)).toEqual([bundle, "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
		expect(entries).toContain("/synthetic/login/bin");
		expect(entries).toContain("/synthetic/login/tools");
		expect(entries).toContain(path.join(home, ".local/bin"));
		expect(entries).toContain(path.join(home, ".bun/bin"));
		expect(entries).toContain(path.join(home, ".cargo/bin"));
		expect(entries).toContain(path.join(home, ".volta/bin"));
		expect(entries).toContain(path.join(home, ".asdf/shims"));
		expect(entries).toContain(path.join(home, ".local/share/mise/shims"));
		expect(entries).toContain("/opt/homebrew/bin");
		expect(entries).toContain("/usr/local/bin");
		expect(entries.every(entry => entry.startsWith("/") && !entry.includes("\0"))).toBe(true);
	});
});

test("reads static PATH from .zlogin after .zshrc without executing it", async () => {
	await withHomeAsync(async home => {
		const marker = path.join(home, "marker");
		await Bun.write(path.join(home, ".zshrc"), "export PATH=/synthetic/zshrc/bin\n");
		await Bun.write(path.join(home, ".zlogin"), `touch "${marker}"\nexport PATH=/synthetic/zlogin/bin\n`);
		const entries = pathEntries(
			resolveGuiPath({ inheritedPath: "/usr/bin:/bin", home, shell: "/bin/zsh", platform: "darwin" }),
		);
		expect(entries).toContain("/synthetic/zlogin/bin");
		expect(entries).not.toContain("/synthetic/zshrc/bin");
		expect(await Bun.file(marker).exists()).toBe(false);
	});
});

test("reads only zsh startup files for a zsh user when Bash startup files conflict", async () => {
	await withHomeAsync(async home => {
		await Bun.write(path.join(home, ".zprofile"), "export PATH=/synthetic/zsh/login/bin\n");
		await Bun.write(path.join(home, ".bash_profile"), "export PATH=/synthetic/bash/profile/bin\n");
		await Bun.write(path.join(home, ".bashrc"), "export PATH=/synthetic/bash/interactive/bin\n");
		const entries = pathEntries(
			resolveGuiPath({
				inheritedPath: "/usr/bin:/bin",
				home,
				shell: "/bin/zsh",
				platform: "darwin",
			}),
		);
		expect(entries).toContain("/synthetic/zsh/login/bin");
		expect(entries).not.toContain("/synthetic/bash/profile/bin");
		expect(entries).not.toContain("/synthetic/bash/interactive/bin");
	});
});

test("reads only the first readable Bash login file when Bash and zsh startup files conflict", async () => {
	await withHomeAsync(async home => {
		await Bun.write(path.join(home, ".bash_profile"), "export PATH=/synthetic/bash/profile/bin\n");
		await Bun.write(path.join(home, ".bash_login"), "export PATH=/synthetic/bash/login/bin\n");
		await Bun.write(path.join(home, ".profile"), "export PATH=/synthetic/bash/posix/bin\n");
		await Bun.write(path.join(home, ".bashrc"), "export PATH=/synthetic/bash/interactive/bin\n");
		await Bun.write(path.join(home, ".zlogin"), "export PATH=/synthetic/zsh/login/bin\n");
		const entries = pathEntries(
			resolveGuiPath({
				inheritedPath: "/usr/bin:/bin",
				home,
				shell: "/opt/homebrew/bin/bash",
				platform: "darwin",
			}),
		);
		expect(entries).toContain("/synthetic/bash/profile/bin");
		expect(entries).not.toContain("/synthetic/bash/login/bin");
		expect(entries).not.toContain("/synthetic/bash/posix/bin");
		expect(entries).not.toContain("/synthetic/bash/interactive/bin");
		expect(entries).not.toContain("/synthetic/zsh/login/bin");
	});
});

test("falls back through missing Bash login files in order without reading .bashrc", async () => {
	await withHomeAsync(async home => {
		const resolve = (): string[] =>
			pathEntries(
				resolveGuiPath({
					inheritedPath: "/usr/bin:/bin",
					home,
					shell: "/bin/bash",
					platform: "darwin",
				}),
			);
		await Bun.write(path.join(home, ".bashrc"), "export PATH=/synthetic/bash/interactive/bin\n");
		expect(resolve()).not.toContain("/synthetic/bash/interactive/bin");

		await Bun.write(path.join(home, ".profile"), "export PATH=/synthetic/bash/posix/bin\n");
		expect(resolve()).toContain("/synthetic/bash/posix/bin");
		expect(resolve()).not.toContain("/synthetic/bash/interactive/bin");

		await Bun.write(path.join(home, ".bash_login"), "export PATH=/synthetic/bash/login/bin\n");
		expect(resolve()).toContain("/synthetic/bash/login/bin");
		expect(resolve()).not.toContain("/synthetic/bash/posix/bin");
		expect(resolve()).not.toContain("/synthetic/bash/interactive/bin");

		await Bun.write(path.join(home, ".bash_profile"), "export PATH=/synthetic/bash/profile/bin\n");
		expect(resolve()).toContain("/synthetic/bash/profile/bin");
		expect(resolve()).not.toContain("/synthetic/bash/login/bin");
		expect(resolve()).not.toContain("/synthetic/bash/posix/bin");
	});
});

test("stops at the first readable Bash profile even when it sets no PATH", async () => {
	await withHomeAsync(async home => {
		await Bun.write(path.join(home, ".bash_profile"), "export EDITOR=vi\n");
		await Bun.write(path.join(home, ".bash_login"), "export PATH=/synthetic/bash/login/bin\n");
		await Bun.write(path.join(home, ".profile"), "export PATH=/synthetic/bash/posix/bin\n");
		const entries = pathEntries(
			resolveGuiPath({
				inheritedPath: "/usr/bin:/bin",
				home,
				shell: "/bin/bash",
				platform: "darwin",
			}),
		);
		expect(entries).not.toContain("/synthetic/bash/login/bin");
		expect(entries).not.toContain("/synthetic/bash/posix/bin");
	});
});

test("does not read another shell family's PATH when the active shell is neither zsh nor Bash", async () => {
	await withHomeAsync(async home => {
		await Bun.write(path.join(home, ".zshrc"), "export PATH=/synthetic/zsh/bin\n");
		await Bun.write(path.join(home, ".bashrc"), "export PATH=/synthetic/bash/bin\n");
		for (const shell of ["/usr/bin/fish", null]) {
			const entries = pathEntries(
				resolveGuiPath({
					inheritedPath: "/usr/bin:/bin",
					home,
					shell,
					platform: "darwin",
				}),
			);
			expect(entries).not.toContain("/synthetic/zsh/bin");
			expect(entries).not.toContain("/synthetic/bash/bin");
		}
	});
});

test("parses static shell PATH assignments without executing shell configuration", async () => {
	await withHomeAsync(async home => {
		const marker = path.join(home, "marker");
		await Bun.write(path.join(home, ".zprofile"), "export PATH=/synthetic/static/bin\n");
		await Bun.write(
			path.join(home, ".zshrc"),
			[
				`touch ${marker}`,
				`export PATH="$(touch ${marker}; echo /synthetic/executed/bin):$PATH"`,
				`export EVIL=\`touch ${marker}\``,
				`export DYNAMIC="$HOME/.dynamic/bin"`,
			].join("\n"),
		);
		const entries = pathEntries(
			resolveGuiPath({ inheritedPath: "/usr/bin:/bin", home, shell: "/bin/zsh", platform: "darwin" }),
		);
		expect(await Bun.file(marker).exists()).toBe(false);
		expect(entries).toContain("/synthetic/static/bin");
		expect(
			entries.some(entry => entry.includes("executed") || entry.includes("$") || entry.includes(".dynamic")),
		).toBe(false);
	});
});

test("never inserts relative or empty PATH entries and ignores an unusable home", async () => {
	await withHomeAsync(async home => {
		await Bun.write(path.join(home, ".zshrc"), 'export PATH="relative/bin::~/tools:/absolute/bin:/also/absolute"\n');
		const entries = pathEntries(
			resolveGuiPath({
				inheritedPath: "/usr/bin::./relative:/bin",
				home,
				shell: "/bin/zsh",
				platform: "darwin",
			}),
		);
		expect(entries).toEqual(
			expect.arrayContaining(["/usr/bin", "/bin", path.join(home, "tools"), "/absolute/bin", "/also/absolute"]),
		);
		expect(entries).not.toContain("relative/bin");
		expect(entries).not.toContain("./relative");
		expect(entries).not.toContain("");
		expect(entries.every(entry => entry.length > 0 && entry.startsWith("/"))).toBe(true);

		const relativeEntries = pathEntries(
			resolveGuiPath({ inheritedPath: "/usr/bin", home: "relative/home", platform: "darwin" }),
		);
		expect(relativeEntries).toEqual(expect.arrayContaining(["/usr/bin", "/opt/homebrew/bin"]));
		expect(relativeEntries.some(entry => entry.includes("relative/home"))).toBe(false);
		expect(relativeEntries.every(entry => entry.length > 0 && entry.startsWith("/"))).toBe(true);
	});
});

test("rejects delimiter-bearing homes and aliases of the project", async () => {
	await withHomeAsync(async root => {
		const colon = path.join(root, "a:b");
		await fs.mkdir(colon);
		const alias = path.join(root, "checkout");
		await fs.symlink(process.cwd(), alias, "junction");
		for (const home of [colon, alias]) {
			const entries = pathEntries(resolveGuiPath({ inheritedPath: "/usr/bin", home, platform: "darwin" }));
			expect(entries.every(entry => path.posix.isAbsolute(entry))).toBe(true);
			expect(entries.some(entry => entry.startsWith(root))).toBe(false);
		}
	});
});

test("preserves existing explicit PATH precedence without duplicating entries", async () => {
	await withHomeAsync(async home => {
		const inherited = "/bundle:/opt/homebrew/bin:/custom/bin:/usr/bin";
		const entries = pathEntries(
			resolveGuiPath({ inheritedPath: inherited, home, shell: "/bin/zsh", platform: "darwin" }),
		);
		expect(entries.slice(0, 4)).toEqual(["/bundle", "/opt/homebrew/bin", "/custom/bin", "/usr/bin"]);
		expect(entries.filter(entry => entry === "/opt/homebrew/bin")).toHaveLength(1);
		expect(entries.filter(entry => entry === path.join(home, ".local/bin"))).toHaveLength(1);
	});
});

test("applies the resolved PATH to both the Host and the broker it launches", async () => {
	await withHomeAsync(async home => {
		await Bun.write(path.join(home, ".zprofile"), "export PATH=/synthetic/host/bin\n");
		await Bun.write(path.join(home, ".bashrc"), "export PATH=/synthetic/bash/bin\n");
		const bundle = "/Applications/Gajae Code.app/Contents/MacOS";
		const basePath = `${bundle}:/usr/bin:/bin`;
		const result = await probeEnvironment({
			HOME: home,
			PATH: basePath,
			SHELL: "/bin/zsh",
			GJC_DESKTOP_DATA_DIR: path.join(home, "data"),
			GJC_DESKTOP_AGENT_DIR: path.join(home, "explicit"),
		});
		if (process.platform !== "darwin") {
			expect(result).toEqual({ code: 0, stderr: "", hostPath: basePath, brokerPath: basePath });
			return;
		}
		expect(result).toEqual({
			code: 0,
			stderr: "",
			hostPath: expect.stringContaining("/synthetic/host/bin"),
			brokerPath: result.hostPath,
		});
		const entries = pathEntries(result.hostPath ?? undefined);
		expect(entries.slice(0, 3)).toEqual([bundle, "/usr/bin", "/bin"]);
		expect(entries).toContain("/opt/homebrew/bin");
		expect(entries).toContain(path.join(home, ".bun/bin"));
		expect(result.hostPath).not.toContain("/synthetic/bash/bin");
	});
});

test("does not change an isolated QA Host's or broker's PATH", async () => {
	await withHomeAsync(async home => {
		await Bun.write(path.join(home, ".zprofile"), "export PATH=/synthetic/isolated/bin\n");
		const basePath = "/Applications/Gajae Code.app/Contents/MacOS:/usr/bin:/bin";
		const result = await probeEnvironment({
			HOME: home,
			PATH: basePath,
			GJC_DESKTOP_ISOLATED: "1",
			GJC_DESKTOP_DATA_DIR: path.join(home, "data"),
		});
		expect(result).toEqual({ code: 0, stderr: "", hostPath: basePath, brokerPath: basePath });
	});
});

async function withHomeAsync<T>(run: (home: string) => Promise<T>): Promise<T> {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-gui-path-"));
	try {
		return await run(home);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
}

async function probeEnvironment(env: Record<string, string>): Promise<{
	code: number;
	stderr: string;
	hostPath: string | null;
	brokerPath: string | null;
}> {
	const script = `import * as loaded from ${JSON.stringify(environmentEntry)};
import { getAgentDir } from "@gajae-code/utils/dirs";
if (getAgentDir() !== process.env.GJC_CODING_AGENT_DIR) throw new Error("stale SDK agent root");
console.log(JSON.stringify({ hostPath: process.env.PATH ?? null, brokerPath: loaded.desktopBrokerEnvironment.PATH ?? null }));`;
	const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
		cwd: root,
		env: { ...env, GJC_CODING_AGENT_DIR: path.join(env.HOME!, "unexpected") },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0 || stderr !== "") return { code, stderr, hostPath: null, brokerPath: null };
	const output = JSON.parse(stdout.trim()) as { hostPath: string | null; brokerPath: string | null };
	return { code, stderr, ...output };
}
