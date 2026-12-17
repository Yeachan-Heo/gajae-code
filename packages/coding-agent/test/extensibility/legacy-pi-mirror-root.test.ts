import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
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
