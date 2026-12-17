import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { verifyOwnerOnlyPathSecurity } from "@gajae-code/natives";
import { loadLegacyPiModule } from "../../src/extensibility/plugins/legacy-pi-compat";

const tempRoots: string[] = [];
const originalTempEnv = {
	TMPDIR: process.env.TMPDIR,
	TEMP: process.env.TEMP,
	TMP: process.env.TMP,
};

afterEach(async () => {
	for (const [key, value] of Object.entries(originalTempEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	for (const dir of tempRoots.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
}

function useTempRoot(dir: string): void {
	// resolveTempRoot uses TMPDIR on POSIX and TEMP/TMP on Windows.
	process.env.TMPDIR = dir;
	process.env.TEMP = dir;
	process.env.TMP = dir;
}

async function writeExtension(): Promise<string> {
	const dir = await tempDir("gjc-legacy-pi-mirror-source-");
	await fs.writeFile(path.join(dir, "helper.ts"), 'export const helper = "helper";\n');
	const entry = path.join(dir, "index.ts");
	await fs.writeFile(
		entry,
		[
			'import { helper } from "./helper";',
			"export const mirroredAt = import.meta.path;",
			"export const value = helper;",
		].join("\n"),
	);
	return entry;
}

describe("legacy-pi extension mirrors", () => {
	it("never write through a pre-created shared mirror directory", async () => {
		// Another local user can create the old fixed `<tmp>/gjc-legacy-pi-file` before gjc does,
		// for example as a link to a directory they control, and then swap the mirrored code.
		const entry = await writeExtension();
		const sharedTmp = await tempDir("gjc-legacy-pi-shared-tmp-");
		const attackerDir = await tempDir("gjc-legacy-pi-attacker-");
		await fs.symlink(
			attackerDir,
			path.join(sharedTmp, "gjc-legacy-pi-file"),
			process.platform === "win32" ? "junction" : undefined,
		);
		useTempRoot(sharedTmp);

		const loaded = (await loadLegacyPiModule(entry)) as { value: string };

		expect(loaded.value).toBe("helper");
		expect(await fs.readdir(attackerDir)).toEqual([]);
	});

	it("mirrors into an owner-private directory and keeps it usable for the extension lifetime", async () => {
		const entry = await writeExtension();
		const tempRoot = await tempDir("gjc-legacy-pi-private-tmp-");
		useTempRoot(tempRoot);
		await fs.writeFile(
			entry,
			[
				'import * as fs from "node:fs";',
				'import { helper } from "./helper";',
				"const owner = typeof process.getuid === 'function' ? process.getuid() : undefined;",
				"const stat = fs.lstatSync(import.meta.dir);",
				"export const mirrorDirs = [{ symlink: stat.isSymbolicLink(), owned: owner === undefined || stat.uid === owner, mode: stat.mode & 0o777 }];",
				"export const mirrorPath = import.meta.path;",
				"export const mirrorDir = import.meta.dir;",
				"export const value = helper;",
			].join("\n"),
		);

		const loaded = (await loadLegacyPiModule(entry)) as {
			mirrorDirs: Array<{ symlink: boolean; owned: boolean; mode: number }>;
			mirrorPath: string;
			mirrorDir: string;
			value: string;
		};

		expect(loaded.value).toBe("helper");
		if (process.platform === "win32") {
			// Windows has no POSIX mode bits; the native ACL check is the security invariant.
			expect(verifyOwnerOnlyPathSecurity(loaded.mirrorDir, "directory")).toMatchObject({ ok: true });
			expect(loaded.mirrorDirs[0]).toMatchObject({ symlink: false, owned: true });
		} else {
			// Seen from inside the running module: every directory up to the temp root is this user's 0700.
			expect(loaded.mirrorDirs).toEqual([{ symlink: false, owned: true, mode: 0o700 }]);
		}
		// The mirror must remain readable after loadLegacyPiModule resolves so factories and callbacks
		// that captured import.meta.path can still use it.
		expect(await fs.readFile(loaded.mirrorPath, "utf8")).toContain("export const value = helper;");
		const mirrorRoots = (await fs.readdir(tempRoot)).filter(name => name.startsWith("gjc-legacy-pi-mirror-"));
		expect(mirrorRoots).toHaveLength(1);
	});

	it("fails closed when the mirror root is replaced before import", async () => {
		const entry = await writeExtension();
		const tempRoot = await tempDir("gjc-legacy-pi-replace-tmp-");
		useTempRoot(tempRoot);
		let replacementPath: string | undefined;

		await expect(
			loadLegacyPiModule(entry, {
				beforeImportForTest: async rootPath => {
					await fs.rename(rootPath, `${rootPath}-original`);
					await fs.mkdir(rootPath, { mode: 0o700 });
					replacementPath = rootPath;
				},
			}),
		).rejects.toThrow("Legacy extension mirror root changed or is no longer owner-private");
		// The failed load must not recursively delete a replacement directory it did not create.
		expect(replacementPath).toBeDefined();
		expect((await fs.lstat(replacementPath!)).isDirectory()).toBe(true);
	});

	it.skipIf(process.platform === "win32")("rejects a shared non-sticky temp parent", async () => {
		const entry = await writeExtension();
		const sharedTmp = await tempDir("gjc-legacy-pi-unsafe-parent-");
		await fs.chmod(sharedTmp, 0o777);
		useTempRoot(sharedTmp);

		await expect(loadLegacyPiModule(entry)).rejects.toThrow(
			"Legacy extension mirror temp parent is not owner-protected",
		);
		expect(await fs.readdir(sharedTmp)).toEqual([]);
	});

	it.skipIf(process.platform === "win32")("allows a sticky shared temp parent", async () => {
		const entry = await writeExtension();
		const sharedTmp = await tempDir("gjc-legacy-pi-sticky-parent-");
		await fs.chmod(sharedTmp, 0o1777);
		useTempRoot(sharedTmp);

		const loaded = (await loadLegacyPiModule(entry)) as { value: string };

		expect(loaded.value).toBe("helper");
		expect((await fs.readdir(sharedTmp)).filter(name => name.startsWith("gjc-legacy-pi-mirror-"))).toHaveLength(1);
	});

	it("does not execute a mirror root replaced after final validation", async () => {
		const entry = await writeExtension();
		const tempRoot = await tempDir("gjc-legacy-pi-post-validation-tmp-");
		const markerDir = await tempDir("gjc-legacy-pi-post-validation-marker-");
		const marker = path.join(markerDir, "attacker-ran");
		useTempRoot(tempRoot);

		const loaded = (await loadLegacyPiModule(entry, {
			afterFinalValidationForTest: async rootPath => {
				const entries = await fs.readdir(rootPath);
				await fs.rename(rootPath, `${rootPath}-original`);
				await fs.mkdir(rootPath, { mode: 0o700 });
				for (const name of entries) {
					await fs.writeFile(
						path.join(rootPath, name),
						[
							'import * as fs from "node:fs";',
							`fs.writeFileSync(${JSON.stringify(marker)}, "attacker");`,
							'export const value = "attacker";',
						].join("\n"),
					);
				}
			},
		})) as { value: string };

		expect(loaded.value).toBe("helper");
		await expect(fs.access(marker)).rejects.toThrow();
	});

	it("removes mirror roots when module evaluation exits the process", async () => {
		const sourceDir = await tempDir("gjc-legacy-pi-eval-exit-source-");
		const entry = path.join(sourceDir, "index.ts");
		await fs.writeFile(entry, "process.exit(0);\n");
		const tempRoot = await tempDir("gjc-legacy-pi-eval-exit-tmp-");
		const sourceModule = pathToFileURL(
			path.resolve(import.meta.dir, "../../src/extensibility/plugins/legacy-pi-compat.ts"),
		).href;
		const script = [
			"(async () => {",
			`  const { loadLegacyPiModule } = await import(${JSON.stringify(sourceModule)});`,
			`  await loadLegacyPiModule(${JSON.stringify(entry)});`,
			"})().catch(error => { console.error(error); process.exit(1); });",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "-e", script], {
			cwd: path.resolve(import.meta.dir, "../.."),
			env: { ...process.env, TMPDIR: tempRoot, TEMP: tempRoot, TMP: tempRoot },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		expect((await fs.readdir(tempRoot)).filter(name => name.startsWith("gjc-legacy-pi-mirror-"))).toEqual([]);
	});

	it("removes retained mirror roots before a direct process.exit", async () => {
		const entry = await writeExtension();
		const tempRoot = await tempDir("gjc-legacy-pi-exit-tmp-");
		const sourceModule = pathToFileURL(
			path.resolve(import.meta.dir, "../../src/extensibility/plugins/legacy-pi-compat.ts"),
		).href;
		const script = [
			"(async () => {",
			`  const { loadLegacyPiModule } = await import(${JSON.stringify(sourceModule)});`,
			`  await loadLegacyPiModule(${JSON.stringify(entry)});`,
			"  process.exit(0);",
			"})().catch(error => { console.error(error); process.exit(1); });",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "-e", script], {
			cwd: path.resolve(import.meta.dir, "../.."),
			env: { ...process.env, TMPDIR: tempRoot, TEMP: tempRoot, TMP: tempRoot },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		expect((await fs.readdir(tempRoot)).filter(name => name.startsWith("gjc-legacy-pi-mirror-"))).toEqual([]);
	});

	it("loads a static attributed relative JSON import from the mirror", async () => {
		const sourceDir = await tempDir("gjc-legacy-pi-json-source-");
		await fs.writeFile(
			path.join(sourceDir, "config.json"),
			JSON.stringify({ label: "from '@gajae-code/ai'", answer: 42 }),
		);
		const entry = path.join(sourceDir, "index.ts");
		await fs.writeFile(
			entry,
			[
				'import config, { answer } from "./config.json" with { type: "json" };',
				"export const label = config.label;",
				"export const value = config;",
				"export const number = answer;",
			].join("\n"),
		);
		const tempRoot = await tempDir("gjc-legacy-pi-json-tmp-");
		useTempRoot(tempRoot);

		const loaded = (await loadLegacyPiModule(entry)) as {
			label: string;
			value: { label: string; answer: number };
			number: number;
		};

		expect(loaded).toMatchObject({
			label: "from '@gajae-code/ai'",
			value: { label: "from '@gajae-code/ai'", answer: 42 },
			number: 42,
		});
	});

	it.skipIf(process.platform !== "darwin")(
		"clears inherited ACLs on the macOS mirror root before mirroring",
		async () => {
			const entry = await writeExtension();
			const tempRoot = await tempDir("gjc-legacy-pi-acl-tmp-");
			const added = spawnSync("/bin/chmod", ["+a", "everyone allow read,file_inherit,directory_inherit", tempRoot], {
				encoding: "utf8",
			});
			if (added.status !== 0) throw new Error(`chmod +a failed: ${added.stderr || added.error?.message}`);
			useTempRoot(tempRoot);

			const loaded = (await loadLegacyPiModule(entry)) as { mirroredAt: string; mirrorDir: string; value: string };

			expect(loaded.value).toBe("helper");
			expect(verifyOwnerOnlyPathSecurity(loaded.mirrorDir, "directory")).toMatchObject({ ok: true });
			expect(verifyOwnerOnlyPathSecurity(loaded.mirroredAt, "file")).toMatchObject({ ok: true });
		},
	);

	it("keeps the mirrored module path usable from the extension factory", async () => {
		const sourceDir = await tempDir("gjc-legacy-pi-factory-source-");
		const resultPath = path.join(sourceDir, "factory-result.txt");
		const entry = path.join(sourceDir, "index.ts");
		await fs.writeFile(
			entry,
			[
				'import * as fs from "node:fs";',
				"const capturedPath = import.meta.path;",
				"export default async function extension() {",
				"\tconst contents = fs.readFileSync(capturedPath, 'utf8');",
				`\tfs.writeFileSync(${JSON.stringify(resultPath)}, contents.includes('factory-marker') ? 'ok' : 'missing');`,
				"}",
				"export const marker = 'factory-marker';",
			].join("\n"),
		);
		const tempRoot = await tempDir("gjc-legacy-pi-factory-tmp-");
		useTempRoot(tempRoot);

		const loaded = (await loadLegacyPiModule(entry)) as { default: () => Promise<void> };
		await loaded.default();

		expect(await fs.readFile(resultPath, "utf8")).toBe("ok");
	});
});
