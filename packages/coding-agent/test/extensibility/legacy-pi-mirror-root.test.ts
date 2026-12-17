import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadLegacyPiModule } from "../../src/extensibility/plugins/legacy-pi-compat";

const tempRoots: string[] = [];
const originalTmpdir = process.env.TMPDIR;

afterEach(async () => {
	if (originalTmpdir === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = originalTmpdir;
	for (const dir of tempRoots.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	tempRoots.push(dir);
	return dir;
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
		await fs.symlink(attackerDir, path.join(sharedTmp, "gjc-legacy-pi-file"));
		process.env.TMPDIR = sharedTmp;

		const loaded = (await loadLegacyPiModule(entry)) as { value: string };

		expect(loaded.value).toBe("helper");
		expect(await fs.readdir(attackerDir)).toEqual([]);
	});

	it("mirrors into an owner-private directory and removes it once the module is loaded", async () => {
		const entry = await writeExtension();
		const tempRoot = await tempDir("gjc-legacy-pi-private-tmp-");
		process.env.TMPDIR = tempRoot;
		await fs.writeFile(
			entry,
			[
				'import * as fs from "node:fs";',
				'import * as path from "node:path";',
				'import { helper } from "./helper";',
				"const owner = typeof process.getuid === 'function' ? process.getuid() : undefined;",
				"const dirs: Array<{ symlink: boolean; owned: boolean; mode: number }> = [];",
				`for (let dir = import.meta.dir; dir !== ${JSON.stringify(tempRoot)}; dir = path.dirname(dir)) {`,
				"\tconst stat = fs.lstatSync(dir);",
				"\tdirs.push({ symlink: stat.isSymbolicLink(), owned: owner === undefined || stat.uid === owner, mode: stat.mode & 0o777 });",
				"}",
				"export const mirrorDirs = dirs;",
				"export const value = helper;",
			].join("\n"),
		);

		const loaded = (await loadLegacyPiModule(entry)) as {
			mirrorDirs: Array<{ symlink: boolean; owned: boolean; mode: number }>;
			value: string;
		};

		expect(loaded.value).toBe("helper");
		// Seen from inside the running module: every directory up to the temp root is this user's 0700.
		expect(loaded.mirrorDirs).toEqual([{ symlink: false, owned: true, mode: 0o700 }]);
		expect(await fs.readdir(tempRoot)).toEqual([]);
	});
});
