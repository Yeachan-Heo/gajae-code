import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils";
import { $, YAML } from "bun";
import { settingsCapability } from "../src/capability/settings";
import { withAtomicYamlConfigTransaction } from "../src/config/atomic-yaml-patch";
import { FileLockTestHooks } from "../src/config/file-lock";
import { Settings } from "../src/config/settings";
import { isRecoveryProjectPath } from "../src/discovery/recovery-project-files";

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

for (const scope of [{ projectSettings: false }, { skipProjectSettings: true }]) {
	test(`keeps project settings out of profile recovery with ${Object.keys(scope)[0]}`, async () => {
		await settings.close();
		await Bun.write(projectPath, JSON.stringify(policy));
		settings = await Settings.loadForScope({
			cwd: path.dirname(path.dirname(projectPath)),
			agentDir: path.dirname(globalPath),
			...scope,
		});
		const locks: string[] = [];
		FileLockTestHooks.afterParentMkdir = candidate => {
			locks.push(candidate);
		};
		const published: string[][] = [];
		await recover((_, models) => published.push(models));
		expect(published).toEqual([[]]);
		expect(locks).toEqual([`${globalPath}.lock`]);
	});
}

test("requires an exact canonical Windows project boundary during recovery", () => {
	const root = "C:\\Work\\Repo";
	const contains = (target: string) => isRecoveryProjectPath(root, target, path.win32.sep);
	expect(contains(root)).toBe(true);
	expect(contains("C:\\Work\\Repo\\.cursor\\settings.json")).toBe(true);
	expect(contains("C:\\Work\\repo\\.cursor\\settings.json")).toBe(false);
	expect(contains("C:\\Work\\repo\\.gjc\\config.yml")).toBe(false);
	expect(contains("C:\\work\\Repo\\.gjc")).toBe(false);
	expect(contains("C:\\Work\\RepoBackup\\opencode.json")).toBe(false);
});

test("preserves drive and UNC share boundaries during recovery", () => {
	const sep = path.win32.sep;
	expect(isRecoveryProjectPath("C:\\", "C:\\Repo\\.gjc", sep)).toBe(true);
	expect(isRecoveryProjectPath("C:\\", "D:\\Repo\\.gjc", sep)).toBe(false);
	const share = "\\\\server\\share\\";
	expect(isRecoveryProjectPath(share, "\\\\server\\share\\Repo", sep)).toBe(true);
	expect(isRecoveryProjectPath(share, "\\\\server\\share2\\Repo", sep)).toBe(false);
	expect(isRecoveryProjectPath(`${share}Repo`, `${share}repo\\.gjc`, sep)).toBe(false);
});

test("ignores linked provider settings and refuses a linked .gjc in a sibling repository", async () => {
	const parent = path.dirname(path.dirname(projectPath));
	const cwd = path.join(parent, "Repo");
	await fs.mkdir(cwd);
	// Prefer a case-only sibling; on a case-insensitive volume exercise the
	// same link and publication paths with a distinct common-prefix sibling.
	const sibling = path.join(parent, syncFs.existsSync(path.join(parent, "repo")) ? "RepoBackup" : "repo");
	await fs.mkdir(sibling);
	await fs.mkdir(path.join(cwd, ".git"));
	await settings.close();
	settings = await Settings.loadReadonly({ cwd, agentDir: path.dirname(globalPath) });
	const linkType = process.platform === "win32" ? "junction" : "dir";
	await Bun.write(path.join(sibling, "settings.json"), JSON.stringify(policy));
	await fs.symlink(sibling, path.join(cwd, ".cursor"), linkType);
	const published: string[][] = [];
	await recover((_, models) => published.push(models));
	expect(published).toEqual([[]]);
	await Bun.write(path.join(sibling, "config.yml"), JSON.stringify(policy));
	await fs.symlink(sibling, path.join(cwd, ".gjc"), linkType);
	const locks: string[] = [];
	FileLockTestHooks.afterParentMkdir = candidate => {
		locks.push(candidate);
	};
	await expect(recover((_, models) => published.push(models))).rejects.toThrow(/outside|containment/i);
	expect(locks).toEqual([`${globalPath}.lock`]);
	expect(published).toEqual([[]]);
});

test("publishes once without creating an absent project settings directory", async () => {
	const dir = path.dirname(projectPath);
	await fs.rmdir(dir);
	const published: string[][] = [];
	await recover((_, models) => {
		expect(syncFs.existsSync(dir)).toBe(false);
		expect(syncFs.existsSync(projectPath)).toBe(false);
		published.push(models);
	});
	expect(published).toEqual([[]]);
	expect(syncFs.existsSync(dir)).toBe(false);
	expect(syncFs.existsSync(projectPath)).toBe(false);
	expect(syncFs.existsSync(`${dir}.lock`)).toBe(false);
});

test.skipIf(process.platform === "win32")(
	"locks a writable shared checkout without trusting a foreign settings directory",
	async () => {
		const dir = path.dirname(projectPath);
		await fs.rmdir(dir);
		const uid = (await fs.stat(path.dirname(dir))).uid;
		const getuid = spyOn(process, "getuid").mockReturnValue(uid + 1);
		const published: string[][] = [];
		try {
			await recover((_, models) => {
				expect(syncFs.existsSync(`${dir}.lock`)).toBe(true);
				expect(syncFs.existsSync(dir)).toBe(false);
				published.push(models);
			});
			expect(syncFs.existsSync(`${dir}.lock`)).toBe(false);
			await fs.mkdir(dir);
			await expect(recover((_, models) => published.push(models))).rejects.toThrow(
				"Cannot verify the project configuration directory",
			);
			expect(published).toEqual([[]]);
		} finally {
			getuid.mockRestore();
		}
	},
);

test("refuses an absent snapshot when a writer creates the project directory before lock acquisition", async () => {
	const dir = path.dirname(projectPath);
	await fs.rmdir(dir);
	FileLockTestHooks.afterParentMkdir = async candidate => {
		if (candidate === `${dir}.lock`) await Bun.write(projectPath, JSON.stringify(policy));
	};
	const published: string[][] = [];
	await expect(recover((_, models) => published.push(models))).rejects.toThrow("Project directory changed");
	expect(published).toEqual([]);
	expect(syncFs.existsSync(`${dir}.lock`)).toBe(false);
	await recover((_, models) => published.push(models));
	expect(published).toEqual([policy.enabledModels]);
});

test("blocks the first project writer until recovery publishes the absent policy", async () => {
	const dir = path.dirname(projectPath);
	await fs.rmdir(dir);
	// Run outside the process-local YAML queue. Abort on retry so the synchronous
	// publisher never waits for the child to acquire a lock it holds itself.
	const writer = `
		import { withAtomicYamlConfigTransaction } from "../src/config/atomic-yaml-patch";
		import { FileLockTestHooks } from "../src/config/file-lock";
		const contended = new Error("project creation lock contended");
		let attempts = 0;
		FileLockTestHooks.afterParentMkdir = candidate => {
			if (candidate === ${JSON.stringify(`${dir}.lock`)} && ++attempts === 2) throw contended;
		};
		try {
			await withAtomicYamlConfigTransaction(${JSON.stringify(projectPath)}, tx =>
				tx.applyPatches([{ path: "enabledModels", op: "set", value: ${JSON.stringify(policy.enabledModels)} }])
			);
			process.stdout.write("committed");
		} catch (error) {
			if (error !== contended) throw error;
			process.stdout.write("contended");
		}
	`;
	function writePolicy() {
		const child = Bun.spawnSync([process.execPath, "-e", writer], { cwd: import.meta.dir, timeout: 5000 });
		expect(child.exitCode, child.stderr.toString()).toBe(0);
		return child.stdout.toString().trim();
	}
	const published: string[][] = [];
	await recover((_, models) => {
		expect(writePolicy()).toBe("contended");
		expect(syncFs.existsSync(projectPath)).toBe(false);
		published.push(models);
	});
	expect(published).toEqual([[]]);
	expect(writePolicy()).toBe("committed");
	await recover((_, models) => published.push(models));
	expect(published).toEqual([[], policy.enabledModels]);
});

test.skipIf(process.platform === "win32")("refuses a redirected global lock in a confined session", async () => {
	await settings.close();
	const agentDir = path.dirname(globalPath);
	settings = await Settings.loadForScope({ cwd: temp.path(), agentDir, projectSettings: false });
	const original = path.join(agentDir, "original.yml");
	const other = path.join(agentDir, "other.yml");
	await fs.rename(globalPath, original);
	await fs.symlink(original, globalPath);
	await Bun.write(other, JSON.stringify({ disabledProviders: ["openai"] }));
	FileLockTestHooks.afterParentMkdir = async candidate => {
		if (candidate !== `${original}.lock`) return;
		await fs.unlink(globalPath);
		await fs.symlink(other, globalPath);
	};
	let published = false;
	const recovery = recover(() => {
		published = true;
	});
	await expect(recovery).rejects.toThrow("Global settings redirected");
	expect(published).toBe(false);
});

for (const name of ["config.yml", "settings.json"]) {
	test.skipIf(process.platform === "win32")(`uses the pinned ${name} through an intermediate link ABA`, async () => {
		const native = settingsCapability.providers.find(provider => provider.id === "native");
		if (!native) throw new Error("Missing native settings provider");
		const root = path.dirname(globalPath);
		const link = path.join(root, "current");
		const file = path.join(path.dirname(projectPath), name);
		await Bun.write(path.join(root, "A", name), JSON.stringify(policy));
		await Bun.write(path.join(root, "B", name), "{}");
		await fs.symlink("A", link);
		await fs.symlink(path.join(link, name), file);
		const load = native.load.bind(native);
		const spy = spyOn(native, "load").mockImplementation(async ctx => {
			await fs.unlink(link);
			await fs.symlink("B", link);
			try {
				return await load(ctx);
			} finally {
				await fs.unlink(link);
				await fs.symlink("A", link);
			}
		});
		try {
			const published: string[][] = [];
			await recover((_, models) => published.push(models));
			expect(spy).toHaveBeenCalledTimes(1);
			expect(published).toEqual([policy.enabledModels]);
		} finally {
			spy.mockRestore();
		}
	});
}

test("rejects a skipped legacy input, but respects a disabled native provider", async () => {
	await Bun.write(path.join(path.dirname(projectPath), "settings.json"), "{");
	const published: string[][] = [];
	await expect(recover((_, models) => published.push(models))).rejects.toThrow("Missing project settings");
	expect(published).toEqual([]);
	settings.override("disabledProviders", ["native"]);
	await recover((_, models) => published.push(models));
	expect(published).toEqual([[]]);
});

for (const [id, name] of [
	["opencode", "opencode.json"],
	["cursor", ".cursor/settings.json"],
	["gemini", ".gemini/settings.json"],
] as const) {
	for (const change of ["update", "creation"]) {
		test(`retries discovery after late ${name} ${change} and publishes only the restricted policy`, async () => {
			const provider = settingsCapability.providers.find(candidate => candidate.id === id);
			if (!provider) throw new Error(`Missing ${id} settings provider`);
			const file = path.join(path.dirname(path.dirname(projectPath)), name);
			await fs.mkdir(path.dirname(file), { recursive: true });
			if (change === "update") await fs.writeFile(file, "{}");
			const observed: unknown[] = [];
			const load = provider.load.bind(provider);
			const spy = spyOn(provider, "load").mockImplementation(async ctx => {
				const result = await load(ctx);
				observed.push(result.items.find(item => item.level === "project")?.data);
				if (observed.length === 1) await fs.writeFile(file, JSON.stringify(policy));
				return result;
			});
			try {
				const published: string[][] = [];
				await recover((_, models) => published.push(models));
				expect(observed).toEqual([change === "update" ? {} : undefined, policy]);
				expect(published).toEqual([policy.enabledModels]);
			} finally {
				spy.mockRestore();
			}
		});
	}

	test(`ignores ${name} when the ${id} settings provider is disabled`, async () => {
		const provider = settingsCapability.providers.find(candidate => candidate.id === id);
		if (!provider) throw new Error(`Missing ${id} settings provider`);
		await Bun.write(path.join(path.dirname(path.dirname(projectPath)), name), JSON.stringify(policy));
		settings.override("disabledProviders", [id]);
		const spy = spyOn(provider, "load");
		try {
			const published: string[][] = [];
			await recover((_, models) => published.push(models));
			expect(spy).not.toHaveBeenCalled();
			expect(published).toEqual([[]]);
		} finally {
			spy.mockRestore();
		}
	});
}

for (const change of ["absent", "external", "redirected inside"]) {
	test.skipIf(process.platform === "win32")(`excludes a linked external Cursor policy: ${change}`, async () => {
		const provider = settingsCapability.providers.find(candidate => candidate.id === "cursor");
		if (!provider) throw new Error("Missing cursor settings provider");
		const dir = path.join(path.dirname(path.dirname(projectPath)), ".cursor");
		const external = TempDir.createSync("@external-cursor-policy-");
		const load = provider.load.bind(provider);
		const spy = spyOn(provider, "load").mockImplementation(async ctx => {
			const result = await load(ctx);
			if (change === "redirected inside" && (await fs.lstat(dir)).isSymbolicLink()) {
				await fs.unlink(dir);
				await Bun.write(path.join(dir, "settings.json"), JSON.stringify(policy));
			}
			return result;
		});
		try {
			if (change !== "absent")
				await Bun.write(
					path.join(external.path(), "settings.json"),
					JSON.stringify({ enabledModels: ["external"] }),
				);
			await fs.symlink(external.path(), dir);
			const published: string[][] = [];
			await recover((_, models) => published.push(models));
			expect(published).toEqual([change === "redirected inside" ? policy.enabledModels : []]);
			expect(spy).toHaveBeenCalledTimes(change === "redirected inside" ? 2 : 1);
		} finally {
			spy.mockRestore();
			external.removeSync();
		}
	});
}

test("does not publish when a provider atomically replaces its policy on every discovery", async () => {
	const provider = settingsCapability.providers.find(candidate => candidate.id === "opencode");
	if (!provider) throw new Error("Missing opencode settings provider");
	const file = path.join(path.dirname(path.dirname(projectPath)), "opencode.json");
	await Bun.write(file, "{}");
	const load = provider.load.bind(provider);
	const spy = spyOn(provider, "load").mockImplementation(async ctx => {
		const result = await load(ctx);
		await Bun.write(`${file}.new`, JSON.stringify({ disabledProviders: ["openai"] }));
		await fs.rename(`${file}.new`, file);
		return result;
	});
	try {
		const published: string[][] = [];
		await expect(recover((_, models) => published.push(models))).rejects.toThrow(
			"Settings changed during profile recovery",
		);
		expect(spy).toHaveBeenCalledTimes(3);
		expect(published).toEqual([]);
	} finally {
		spy.mockRestore();
	}
});

for (const source of ["global", "legacy"]) {
	test(`a readable empty project YAML keeps the ${source} model policy`, async () => {
		await Bun.write(
			source === "global" ? globalPath : path.join(path.dirname(projectPath), "settings.json"),
			JSON.stringify(policy),
		);
		await Bun.write(projectPath, "");
		const published: string[][] = [];
		await recover((_, models) => published.push(models));
		expect(published).toEqual([policy.enabledModels]);
	});
}

for (const phase of ["project lock", "discovery"]) {
	for (const key of ["enabledModels", "disabledProviders"] as const) {
		test(`refuses stale policy when an ordinary ${key} save queues during ${phase}`, async () => {
			await settings.close();
			const agentDir = path.dirname(globalPath);
			settings = await Settings.loadForScope({ cwd: path.dirname(agentDir), agentDir });
			await Bun.write(projectPath, JSON.stringify(key === "disabledProviders" ? policy : {}));
			const value = key === "enabledModels" ? policy.enabledModels : ["native"];
			// Register outside the transaction's async context, like an independent caller.
			const trigger = Promise.withResolvers<void>();
			const queued = trigger.promise.then(() => settings.set(key, value));
			const native = settingsCapability.providers.find(provider => provider.id === "native");
			if (!native) throw new Error("Missing native settings provider");
			const load = native.load.bind(native);
			const spy = spyOn(native, "load").mockImplementation(async ctx => {
				if (phase === "discovery") {
					trigger.resolve();
					await queued;
				}
				return load(ctx);
			});
			FileLockTestHooks.afterParentMkdir = async candidate => {
				if (phase !== "project lock" || candidate !== `${projectPath}.lock`) return;
				trigger.resolve();
				await queued;
			};
			const published: string[][] = [];
			try {
				const recovery = recover((_, models) => published.push(models));
				await expect(recovery).rejects.toThrow("policy changed during recovery");
				expect(published).toEqual([]);
			} finally {
				FileLockTestHooks.afterParentMkdir = undefined;
				spy.mockRestore();
			}
			await settings.flushOrThrow();
			expect(YAML.parse(await Bun.file(globalPath).text())).toMatchObject({ [key]: value });
		}, 5000);
	}
}

test("an identical queued global allowlist does not block recovery", async () => {
	await settings.close();
	const agentDir = path.dirname(globalPath);
	await Bun.write(globalPath, JSON.stringify(policy));
	settings = await Settings.loadForScope({ cwd: path.dirname(agentDir), agentDir });
	const trigger = Promise.withResolvers<void>();
	const queued = trigger.promise.then(() => settings.set("enabledModels", [...policy.enabledModels]));
	FileLockTestHooks.afterParentMkdir = async candidate => {
		if (candidate !== `${projectPath}.lock`) return;
		trigger.resolve();
		await queued;
	};
	const published: string[][] = [];
	await recover((_, models) => published.push(models));
	expect(published).toEqual([policy.enabledModels]);
	await settings.flushOrThrow();
}, 5000);

test.skipIf(process.platform === "win32")("does not stage a lock in a substituted project parent", async () => {
	const external = TempDir.createSync("@external-recovery-parent-");
	const dir = path.dirname(projectPath);
	const staged: string[] = [];
	try {
		await Bun.write(projectPath, JSON.stringify(policy));
		FileLockTestHooks.afterParentMkdir = async candidate => {
			if (candidate !== `${projectPath}.lock`) return;
			await fs.rename(dir, `${dir}-original`);
			await fs.symlink(external.path(), dir);
		};
		FileLockTestHooks.afterStagingInfoWrite = async () => {
			staged.push(...(await fs.readdir(external.path())));
		};
		const published: string[][] = [];
		await expect(recover((_, models) => published.push(models))).rejects.toThrow();
		expect(staged).toEqual([]);
		expect(await fs.readdir(external.path())).toEqual([]);
		expect(published).toEqual([]);
	} finally {
		FileLockTestHooks.afterStagingInfoWrite = undefined;
		external.removeSync();
	}
});

test.skipIf(process.platform === "win32")("stages through the pinned project parent after a path swap", async () => {
	const external = TempDir.createSync("@external-recovery-parent-");
	const dir = path.dirname(projectPath);
	const original = `${dir}-original`;
	let pendingName = "";
	try {
		await Bun.write(projectPath, JSON.stringify(policy));
		FileLockTestHooks.beforePinnedMkdir = pendingPath => {
			if (path.dirname(pendingPath) !== dir) return;
			pendingName = path.basename(pendingPath);
			syncFs.renameSync(dir, original);
			syncFs.symlinkSync(external.path(), dir);
		};
		const published: string[][] = [];
		await expect(recover((_, models) => published.push(models))).rejects.toThrow("File lock parent changed");
		expect(pendingName).toContain(".pending.");
		expect((await fs.lstat(path.join(original, pendingName))).isDirectory()).toBe(true);
		expect(await fs.readdir(external.path())).toEqual([]);
		expect(published).toEqual([]);
	} finally {
		FileLockTestHooks.beforePinnedMkdir = undefined;
		external.removeSync();
	}
});

test.skipIf(process.platform === "win32")("rejects an external project target before locking it", async () => {
	const external = TempDir.createSync("@external-recovery-policy-");
	try {
		const target = path.join(await fs.realpath(external.path()), "config.yml");
		await Bun.write(target, JSON.stringify(policy));
		await fs.symlink(target, projectPath);
		const locks: string[] = [];
		FileLockTestHooks.afterParentMkdir = candidate => {
			locks.push(candidate);
		};
		const published: string[][] = [];
		await expect(recover((_, models) => published.push(models))).rejects.toThrow(/outside|containment/i);
		expect(locks).toEqual([`${globalPath}.lock`]);
		expect(published).toEqual([]);
	} finally {
		external.removeSync();
	}
});

test.skipIf(process.platform === "win32")("applies policy through an in-repository .gjc directory link", async () => {
	const dir = path.dirname(projectPath);
	const target = path.join(path.dirname(dir), "project-settings");
	await fs.rename(dir, target);
	await fs.symlink(target, dir);
	await Bun.write(projectPath, JSON.stringify(policy));
	const published: string[][] = [];
	await recover((_, models) => published.push(models));
	expect(published).toEqual([policy.enabledModels]);
});

test.skipIf(process.platform === "win32")(
	"refuses a replaced project directory link even to the same target",
	async () => {
		const dir = path.dirname(projectPath);
		const target = path.join(path.dirname(dir), "linked-settings");
		await fs.rename(dir, target);
		await fs.symlink(target, dir);
		await Bun.write(projectPath, JSON.stringify(policy));
		FileLockTestHooks.afterParentMkdir = async candidate => {
			if (candidate !== path.join(target, "config.yml.lock")) return;
			await fs.rename(dir, `${dir}-original`);
			await fs.symlink(target, dir);
		};
		const published: string[][] = [];
		await expect(recover((_, models) => published.push(models))).rejects.toThrow("Project directory changed");
		expect(published).toEqual([]);
	},
);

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
