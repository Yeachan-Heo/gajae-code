import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils";
import { $ } from "bun";
import { withAtomicYamlConfigTransaction } from "../src/config/atomic-yaml-patch";
import { FileLockTestHooks } from "../src/config/file-lock";
import { Settings } from "../src/config/settings";

let temp: TempDir;
let settings: Settings;
let globalPath: string;
let projectPath: string;
const policy = { enabledModels: ["openai/test"] };

beforeEach(async () => {
	temp = TempDir.createSync("@settings-recovery-policy-");
	const cwd = await fs.realpath(temp.path());
	const agentDir = path.join(cwd, "profile");
	globalPath = path.join(agentDir, "config.yml");
	projectPath = path.join(cwd, ".gjc", "config.yml");
	await Bun.write(globalPath, "{}");
	await fs.mkdir(path.dirname(projectPath));
	settings = await Settings.loadReadonly({ cwd, agentDir });
});

afterEach(async () => {
	FileLockTestHooks.afterParentMkdir = undefined;
	await settings.close();
	temp.removeSync();
});

function recover(publish: (snapshot: Readonly<Record<string, unknown>>, enabledModels: string[]) => void) {
	return withAtomicYamlConfigTransaction(globalPath, global => settings.withRecoveryModelPolicy(global, publish));
}

for (const alias of ["shared", "global"]) {
	test.skipIf(process.platform === "win32")(`locks the ${alias} symlink target exactly once`, async () => {
		const target = alias === "global" ? globalPath : path.join(path.dirname(globalPath), "shared.yml");
		await Bun.write(target, JSON.stringify(policy));
		await fs.symlink(target, projectPath);
		const locks: string[] = [];
		FileLockTestHooks.afterParentMkdir = candidate => {
			locks.push(candidate);
		};
		const published: string[][] = [];
		await recover((_, models) => published.push(models));
		expect(published).toEqual([policy.enabledModels]);
		expect(locks).toEqual([...new Set([`${globalPath}.lock`, `${target}.lock`])]);
	});
}

for (const change of ["retarget", "replace", "fifo"]) {
	test.skipIf(process.platform === "win32")(`refuses a project ${change} during lock acquisition`, async () => {
		const target = path.join(path.dirname(globalPath), "shared.yml");
		await Bun.write(target, "{}");
		await fs.symlink(target, projectPath);
		let raced = false;
		FileLockTestHooks.afterParentMkdir = async candidate => {
			if (candidate !== `${target}.lock`) return;
			if (change === "retarget") {
				await fs.unlink(projectPath);
				await fs.symlink(globalPath, projectPath);
			} else {
				await fs.rename(target, `${target}.old`);
				if (change === "fifo") await $`mkfifo ${target}`;
				else await Bun.write(target, "{}");
			}
			raced = true;
		};
		let published = false;
		const recovery = recover(() => {
			published = true;
		});
		await expect(recovery).rejects.toThrow(/regular YAML file|Settings replaced/);
		expect(raced).toBe(true);
		expect(published).toBe(false);
	});
}

test.skipIf(process.platform === "win32")("rejects a project FIFO before taking the project lock", async () => {
	await $`mkfifo ${projectPath}`;
	const recovery = recover(() => {
		throw new Error("unexpected publication");
	});
	await expect(recovery).rejects.toThrow("regular settings file");
});

test("publishes once with refreshed unrelated global edits and identical runtime and project policy", async () => {
	await Bun.write(projectPath, JSON.stringify(policy));
	settings.override("enabledModels", policy.enabledModels);
	FileLockTestHooks.afterParentMkdir = async candidate => {
		if (candidate !== `${projectPath}.lock`) return;
		settings.override("enabledModels", policy.enabledModels);
		await Bun.write(projectPath, JSON.stringify(policy));
		await Bun.write(globalPath, JSON.stringify({ theme: "changed" }));
	};
	const published: unknown[] = [];
	await recover((snapshot, models) => published.push([snapshot.theme, models]));
	expect(published).toEqual([["changed", policy.enabledModels]]);
});
