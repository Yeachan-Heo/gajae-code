import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseSetupArgs, runSetupCommand } from "@gajae-code/coding-agent/cli/setup-cli";
import { ConfigFile } from "@gajae-code/coding-agent/config/config-file";
import * as fileLock from "@gajae-code/coding-agent/config/file-lock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import type { ModelProfileConfig } from "@gajae-code/coding-agent/config/models-config-schema";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { addApiCompatibleProvider, ModelsConfigChangedError } from "@gajae-code/coding-agent/setup/provider-onboarding";
import { YAML } from "bun";

const profile: ModelProfileConfig = {
	display_name: "Concurrent",
	required_providers: ["race-provider"],
	model_mapping: { default: "race-provider/race-model" },
};

describe("concurrent models.yml writers", () => {
	let dir: string;
	let modelsPath: string;
	let auth: AuthStorage;
	let registry: ModelRegistry;
	const restore: (() => void)[] = [];

	const document = async () =>
		YAML.parse(await Bun.file(modelsPath).text()) as {
			providers?: Record<string, { baseUrl?: string }>;
			profiles?: Record<string, unknown>;
		};
	const addProvider = (providerId = "race-provider", extra: Record<string, unknown> = {}) =>
		addApiCompatibleProvider({
			compatibility: "openai",
			providerId,
			baseUrl: "https://race.example.test/v1",
			apiKey: "sk-race",
			models: ["race-model"],
			modelsPath,
			authStorage: auth,
			...extra,
		});

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-models-yml-writers-"));
		modelsPath = path.join(dir, "models.yml");
		auth = await AuthStorage.create(path.join(dir, "auth.db"));
		registry = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
	});

	afterEach(async () => {
		for (const cleanup of restore.splice(0).reverse()) cleanup();
		await registry.dispose();
		auth.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("keeps a profile saved while provider setup is committing", async () => {
		// Pause provider setup at its temporary file, inside the models.yml lock and after its read.
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const open = fs.open;
		const openSpy = spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
			const name = path.basename(String(file));
			if (name.startsWith(".models.yml.") && name.endsWith(".tmp")) {
				entered.resolve();
				await release.promise;
			}
			return open(file, flags, mode);
		});
		restore.push(() => openSpy.mockRestore());
		const adding = addProvider();
		await entered.promise;
		const saving = registry.saveCustomModelProfile("during-setup", profile);
		await Bun.sleep(100);
		// The profile save waits for the lock setup holds...
		expect(await Bun.file(modelsPath).exists()).toBe(false);
		release.resolve();
		await adding;
		await saving;
		// ...then writes into the document that includes the new provider.
		const saved = await document();
		expect(saved.providers?.["race-provider"]).toMatchObject({ baseUrl: "https://race.example.test/v1" });
		expect(saved.profiles?.["during-setup"]).toMatchObject({ display_name: "Concurrent" });
	});

	it("keeps a provider added while a profile save is mid-write", async () => {
		// Pause the profile writer after it read models.yml under the lock (lock acquisition
		// resolves the directory too, so wait until the lock file exists).
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const realpath = fs.realpath;
		let paused = false;
		const realpathSpy = spyOn(fs, "realpath").mockImplementation((async (target, options) => {
			const locked = await fs.stat(`${modelsPath}.lock`).then(
				() => true,
				() => false,
			);
			if (!paused && locked && target === dir) {
				paused = true;
				entered.resolve();
				await release.promise;
			}
			const encoding = typeof options === "string" ? options : options?.encoding;
			return encoding === "buffer" ? realpath(target, { encoding: "buffer" }) : realpath(target, { encoding });
		}) as typeof fs.realpath);
		restore.push(() => realpathSpy.mockRestore());
		const saving = registry.saveCustomModelProfile("mid-write", profile);
		await entered.promise;
		const adding = addProvider();
		await Bun.sleep(100);
		// Provider setup waits for the lock the profile save holds...
		expect(await Bun.file(modelsPath).exists()).toBe(false);
		release.resolve();
		await saving;
		await adding;
		// ...then merges its provider into the document that includes the profile.
		const saved = await document();
		expect(saved.profiles?.["mid-write"]).toMatchObject({ display_name: "Concurrent" });
		expect(saved.providers?.["race-provider"]).toMatchObject({ baseUrl: "https://race.example.test/v1" });
	});

	it("merges setup into the document as it is after its awaited checks", async () => {
		// An edit made outside gjc (no lock) while setup awaits its credential check.
		const outsideEdit = (providers: Record<string, unknown>) => {
			const snapshot = auth.exportSnapshot.bind(auth);
			const spy = spyOn(auth, "exportSnapshot").mockImplementationOnce(() => {
				// exportSnapshot is synchronous, so the outside edit is too.
				syncFs.writeFileSync(modelsPath, YAML.stringify({ providers }));
				return snapshot();
			});
			restore.push(() => spy.mockRestore());
		};
		outsideEdit({ other: { baseUrl: "https://other.example.test/v1", api: "openai-responses" } });
		await addProvider("race-provider", { discoverySignal: new AbortController().signal });
		expect((await document()).providers).toMatchObject({
			other: { baseUrl: "https://other.example.test/v1" },
			"race-provider": { baseUrl: "https://race.example.test/v1" },
		});
		// A change to the same provider in that window refuses the write and keeps the edit.
		const edited = { "race-provider": { baseUrl: "https://hand-edited.example.test/v1", api: "openai-responses" } };
		outsideEdit(edited);
		await expect(
			addProvider("race-provider", { discoverySignal: new AbortController().signal, force: true }),
		).rejects.toBeInstanceOf(ModelsConfigChangedError);
		expect((await document()).providers).toEqual(edited);
	});

	it("reports a held models.yml lock to profile edits without its path", async () => {
		const lock = spyOn(fileLock, "withFileLock").mockImplementationOnce(async filePath => {
			throw new fileLock.FileLockAcquireError(filePath, `${filePath}.lock`, 50, "peer");
		});
		restore.push(() => lock.mockRestore());
		const failure = await registry.saveCustomModelProfile("held", profile).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toBe("Model settings are being saved; try again in a moment.");
		expect((failure as Error).message).not.toContain(dir);
	});

	it("distinguishes persistent models.yml lock failures from contention without leaking paths", async () => {
		const persistentCases = [
			(filePath: string) =>
				new fileLock.FileLockAcquireError(
					filePath,
					`${filePath}.lock`,
					50,
					`orphan transition retained at ${filePath}.lock.removing`,
					"orphan_transition",
					`${filePath}.lock.removing`,
				),
			(filePath: string) =>
				new fileLock.FileLockAcquireError(
					filePath,
					`${filePath}.lock`,
					50,
					"dead owner",
					"acquire_timeout",
					undefined,
					{
						outcome: "cleanup_failed",
						message: "refused by host",
						manualCleanupCommand: `rm -rf -- '${filePath}.lock'`,
					},
				),
		];
		for (const makeError of persistentCases) {
			const lock = spyOn(fileLock, "withFileLock").mockImplementationOnce(async filePath => {
				throw makeError(filePath);
			});
			restore.push(() => lock.mockRestore());
			const failure = await registry.saveCustomModelProfile("stuck", profile).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			const message = (failure as Error).message;
			expect(message).toBe(
				"Model settings are locked by a process that didn't finish; retrying won't help until that lock is cleaned up.",
			);
			for (const leaked of [dir, ".lock", "orphan_transition", "refused by host", "rm -rf"]) {
				expect(message).not.toContain(leaked);
			}
		}

		// Ordinary contention still produces the retryable message.
		const contentionLock = spyOn(fileLock, "withFileLock").mockImplementationOnce(async filePath => {
			throw new fileLock.FileLockAcquireError(filePath, `${filePath}.lock`, 50, "peer");
		});
		restore.push(() => contentionLock.mockRestore());
		const contention = await registry.saveCustomModelProfile("contended", profile).catch((error: unknown) => error);
		expect(contention).toBeInstanceOf(Error);
		expect((contention as Error).message).toBe("Model settings are being saved; try again in a moment.");
	});

	describe("relative models path", () => {
		const relativePath = path.join("nested", "models.yml");
		const nestedDocument = async () =>
			YAML.parse(await Bun.file(path.join(dir, relativePath)).text()) as {
				providers?: Record<string, { baseUrl?: string }>;
				profiles?: Record<string, { display_name?: string }>;
			};

		beforeEach(() => {
			const cwd = process.cwd();
			process.chdir(dir);
			restore.push(() => process.chdir(cwd));
		});

		it("saves, renames and deletes a custom profile relative to the working directory", async () => {
			const relative = new ModelRegistry(auth, relativePath, Settings.isolated(), { automaticRefresh: false });
			try {
				await relative.saveCustomModelProfile("relative", profile);
				expect((await nestedDocument()).profiles?.relative?.display_name).toBe("Concurrent");
				await relative.renameCustomModelProfile("relative", "Renamed");
				expect((await nestedDocument()).profiles?.relative?.display_name).toBe("Renamed");
				await relative.deleteCustomModelProfile("relative");
				expect((await nestedDocument()).profiles).toBeUndefined();
			} finally {
				await relative.dispose();
			}
		});

		// An uncached browser launch, for one, changes the cwd while it awaits an import: the reload after
		// a profile write must read the file the write went to, not the relative path from the new cwd.
		it("reloads the file a profile write went to after the working directory changed", async () => {
			const relative = new ModelRegistry(auth, relativePath, Settings.isolated(), { automaticRefresh: false });
			const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-models-yml-elsewhere-"));
			const realpath = fs.realpath;
			let moved = false;
			// The write resolves the models.yml directory after taking the lock and before writing.
			const realpathSpy = spyOn(fs, "realpath").mockImplementation((async (target, options) => {
				if (!moved && target === path.join(dir, "nested")) {
					moved = true;
					process.chdir(elsewhere);
				}
				const encoding = typeof options === "string" ? options : options?.encoding;
				return encoding === "buffer" ? realpath(target, { encoding: "buffer" }) : realpath(target, { encoding });
			}) as typeof fs.realpath);
			restore.push(() => realpathSpy.mockRestore());
			try {
				await relative.saveCustomModelProfile("moved", profile);
				expect(moved).toBe(true);
				expect((await nestedDocument()).profiles?.moved?.display_name).toBe("Concurrent");
				expect(relative.getModelProfile("moved")).toBeDefined();
				await relative.renameCustomModelProfile("moved", "Renamed");
				expect((await nestedDocument()).profiles?.moved?.display_name).toBe("Renamed");
				expect(relative.getModelProfile("moved")).toBeDefined();
			} finally {
				await relative.dispose();
				await fs.rm(elsewhere, { recursive: true, force: true });
			}
		});

		it("configures a provider from `gjc setup provider --models-path <relative>`", async () => {
			const output: string[] = [];
			const write = spyOn(process.stdout, "write").mockImplementation(chunk => {
				output.push(String(chunk));
				return true;
			});
			restore.push(() => write.mockRestore());
			const exit = spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
				throw new Error(`setup exited with ${code}: ${output.join("")}`);
			});
			restore.push(() => exit.mockRestore());
			const parsed = parseSetupArgs([
				"setup",
				"provider",
				"--compat",
				"openai",
				"--provider",
				"relative-provider",
				"--base-url",
				"https://relative.example.test/v1",
				"--api-key-env",
				"RELATIVE_PROVIDER_KEY",
				"--model",
				"relative-model",
				"--models-path",
				relativePath,
				"--json",
			]);
			if (!parsed) throw new Error("setup provider arguments did not parse");
			await runSetupCommand(parsed);
			expect((await nestedDocument()).providers?.["relative-provider"]?.baseUrl).toBe(
				"https://relative.example.test/v1",
			);
			const result = JSON.parse(output.join("")) as { modelsPath: string };
			expect(result.modelsPath).toBe(path.join(process.cwd(), relativePath));
		});
	});

	it("reloads after a reserved profile write even when models.yml returns to its loaded mtime", async () => {
		const loaded = Math.floor(Date.now() / 1000) - 60;
		const original = JSON.stringify({ profiles: { original: profile } });
		syncFs.writeFileSync(modelsPath, original);
		syncFs.utimesSync(modelsPath, loaded, loaded);
		await registry.refreshStatic();
		expect(registry.getModelProfile("original")).toBeDefined();
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
			expect(registry.getModelProfile("reserved")?.displayName).toBe("Concurrent");
		} finally {
			release();
		}
		// Another writer restores the loaded revision, including its mtime.
		syncFs.writeFileSync(modelsPath, original);
		syncFs.utimesSync(modelsPath, loaded, loaded);
		await registry.refreshStatic();
		expect(registry.getModelProfile("reserved")).toBeUndefined();
		expect(registry.getModelProfile("original")).toBeDefined();
	});

	it("an unchanged reload after a reserved profile write keeps the published catalog", async () => {
		syncFs.writeFileSync(modelsPath, JSON.stringify({}));
		await registry.refreshStatic();
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		const published = registry.getAll();
		await registry.refreshStatic();
		// Rebuilding would drop rows discovered only in memory.
		expect(registry.getAll()).toBe(published);
		expect(registry.getModelProfile("reserved")?.displayName).toBe("Concurrent");
	});

	it("an unchanged reload after a reserved profile write creates models.yml keeps the published catalog", async () => {
		await registry.refreshStatic();
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		const published = registry.getAll();
		await registry.refreshStatic();
		expect(registry.getAll()).toBe(published);
		expect(registry.getModelProfile("reserved")?.displayName).toBe("Concurrent");
	});

	it("applies a profile edit an unlocked editor makes right after a reserved profile write", async () => {
		syncFs.writeFileSync(modelsPath, JSON.stringify({}));
		await registry.refreshStatic();
		const invalidate = ConfigFile.prototype.invalidate;
		let edited = false;
		const invalidateSpy = spyOn(ConfigFile.prototype, "invalidate").mockImplementation(function (
			this: ConfigFile<unknown>,
		) {
			invalidate.call(this);
			if (edited || !syncFs.existsSync(modelsPath) || !syncFs.readFileSync(modelsPath, "utf8").includes("reserved"))
				return;
			edited = true;
			// An editor that ignores the models.yml lock replaces only the profiles.
			syncFs.writeFileSync(modelsPath, JSON.stringify({ profiles: { edited: profile } }));
		});
		restore.push(() => invalidateSpy.mockRestore());
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		expect(edited).toBe(true);
		await registry.refreshStatic();
		expect(registry.getModelProfile("edited")).toBeDefined();
		expect(registry.getModelProfile("reserved")).toBeUndefined();
	});

	it("rebuilds when an editor only reorders case-variant model overrides after a reserved profile write", async () => {
		const overrides = (order: string[]) =>
			JSON.stringify({
				providers: {
					openai: {
						modelOverrides: Object.fromEntries(order.map(id => [id, { name: `${id} override` }])),
					},
				},
			});
		syncFs.writeFileSync(modelsPath, overrides(["GPT-4O", "gpt-4o"]));
		await registry.refreshStatic();
		const before = registry.find("openai", "gpt-4o")?.name;
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		const document = YAML.parse(await Bun.file(modelsPath).text()) as { profiles: unknown };
		const reordered = JSON.parse(overrides(["gpt-4o", "GPT-4O"])) as Record<string, unknown>;
		syncFs.writeFileSync(modelsPath, JSON.stringify({ ...reordered, profiles: document.profiles }));
		await registry.refreshStatic();
		expect(before).toBe("gpt-4o override");
		expect(registry.find("openai", "gpt-4o")?.name).toBe("GPT-4O override");
	});

	it("loads and refreshes a models.yml whose extraBody holds a YAML alias cycle", async () => {
		syncFs.writeFileSync(
			modelsPath,
			[
				"providers:",
				"  cyclic:",
				"    baseUrl: https://cyclic.example.test/v1",
				"    api: openai-completions",
				"    apiKey: sk-cyclic",
				"    compat:",
				"      extraBody: &body",
				"        self: *body",
				"    models:",
				"      - id: cyclic-model",
				"",
			].join("\n"),
		);
		const cyclic = new ModelRegistry(auth, modelsPath, Settings.isolated(), { automaticRefresh: false });
		try {
			await cyclic.refreshStatic();
			expect(cyclic.find("cyclic", "cyclic-model")).toBeDefined();
			await cyclic.refreshStatic();
			expect(cyclic.find("cyclic", "cyclic-model")).toBeDefined();
			let notified = 0;
			const unsubscribe = cyclic.onCatalogChanged(() => notified++);
			const release = await cyclic.reserveSavedModelRestore("restoring-scope");
			try {
				await cyclic.saveCustomModelProfile("reserved", profile);
			} finally {
				release();
			}
			unsubscribe();
			// Profile views hear about the write, and the unchanged rows keep the published catalog.
			expect(notified).toBeGreaterThan(0);
			const published = cyclic.getAll();
			await cyclic.refreshStatic();
			expect(cyclic.getAll()).toBe(published);
			expect(cyclic.getModelProfile("reserved")?.displayName).toBe("Concurrent");
		} finally {
			await cyclic.dispose();
		}
	});

	it("a catalog listener that releases and reloads during a reserved profile write keeps the published catalog", async () => {
		syncFs.writeFileSync(modelsPath, JSON.stringify({}));
		await registry.refreshStatic();
		const published = registry.getAll();
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		let reloading: Promise<void> | undefined;
		let visible: string | undefined;
		const unsubscribe = registry.onCatalogChanged(() => {
			if (reloading) return;
			unsubscribe();
			visible = registry.getModelProfile("reserved")?.displayName;
			release();
			reloading = registry.refreshStatic();
		});
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			unsubscribe();
			release();
		}
		await reloading;
		expect(visible).toBe("Concurrent");
		expect(registry.getAll()).toBe(published);
		expect(registry.getModelProfile("reserved")?.displayName).toBe("Concurrent");
	});

	it("rebuilds when an editor splits a shared YAML alias cycle after a reserved profile write", async () => {
		const withBody = (body: string[]) =>
			[
				"providers:",
				"  cyclic:",
				"    baseUrl: https://cyclic.example.test/v1",
				"    api: openai-completions",
				"    apiKey: sk-cyclic",
				"    compat:",
				"      extraBody:",
				...body.map(line => `        ${line}`),
				"    models:",
				"      - id: cyclic-model",
				"",
			].join("\n");
		syncFs.writeFileSync(modelsPath, withBody(["left: &both", "  self: *both", "right: *both"]));
		await registry.refreshStatic();
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		const published = registry.getAll();
		const document = YAML.parse(await Bun.file(modelsPath).text()) as { profiles: unknown };
		const split = YAML.parse(withBody(["left: &l", "  self: *l", "right: &r", "  self: *r"])) as Record<
			string,
			unknown
		>;
		expect(YAML.stringify({ ...split, profiles: document.profiles })).toContain("*r");
		syncFs.writeFileSync(modelsPath, YAML.stringify({ ...split, profiles: document.profiles }, null, 2));
		await registry.refreshStatic();
		expect(registry.getAll()).not.toBe(published);
		expect(registry.getModelProfile("reserved")?.displayName).toBe("Concurrent");
	});

	it("keeps the published catalog after a reserved profile write when a large scalar sits deep in extraBody", async () => {
		let extraBody: Record<string, unknown> = { payload: "x".repeat(4 * 1024 * 1024) };
		for (let depth = 0; depth < 10; depth++) extraBody = { nested: extraBody };
		syncFs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					large: {
						baseUrl: "https://large.example.test/v1",
						api: "openai-completions",
						apiKey: "sk-large",
						compat: { extraBody },
						models: [{ id: "large-model" }],
					},
				},
			}),
		);
		await registry.refreshStatic();
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		const published = registry.getAll();
		await registry.refreshStatic();
		expect(registry.getAll()).toBe(published);
		expect(registry.find("large", "large-model")).toBeDefined();
	});

	for (const placement of ["value", "map key"] as const) {
		it(`keeps the published catalog after a reserved profile write when a large escape-heavy ${placement} is in extraBody`, async () => {
			// JSON escaping would double this string past the key budget; the raw string fits.
			const quotes = '"'.repeat(17 * 1024 * 1024);
			const extraBody = placement === "value" ? { payload: quotes } : { [quotes]: true };
			syncFs.writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						quoted: {
							baseUrl: "https://quoted.example.test/v1",
							api: "openai-completions",
							apiKey: "sk-quoted",
							compat: { extraBody },
							models: [{ id: "quoted-model" }],
						},
					},
				}),
			);
			await registry.refreshStatic();
			const release = await registry.reserveSavedModelRestore("restoring-scope");
			try {
				await registry.saveCustomModelProfile("reserved", profile);
			} finally {
				release();
			}
			const published = registry.getAll();
			await registry.refreshStatic();
			expect(registry.getAll()).toBe(published);
			expect(registry.find("quoted", "quoted-model")).toBeDefined();
		});
	}

	it("rebuilds when another writer replaced an infinite value with null before a reserved profile write", async () => {
		const withLimit = (limit: string) =>
			[
				"providers:",
				"  bounded:",
				"    baseUrl: https://bounded.example.test/v1",
				"    api: openai-completions",
				"    apiKey: sk-bounded",
				"    compat:",
				"      extraBody:",
				`        limit: ${limit}`,
				"    models:",
				"      - id: bounded-model",
				"",
			].join("\n");
		syncFs.writeFileSync(modelsPath, withLimit(".inf"));
		await registry.refreshStatic();
		const loaded = registry.getAll();
		syncFs.writeFileSync(modelsPath, withLimit("null"));
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		await registry.refreshStatic();
		expect(registry.getAll()).not.toBe(loaded);
		expect(registry.find("bounded", "bounded-model")).toBeDefined();
	});

	it("rebuilds when models.yml is removed after a reserved profile write", async () => {
		syncFs.writeFileSync(modelsPath, JSON.stringify({}));
		await registry.refreshStatic();
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		await fs.rm(modelsPath);
		await registry.refreshStatic();
		expect(registry.getModelProfile("reserved")).toBeUndefined();
	});

	it("rebuilds when another writer changed rows before a reserved profile write", async () => {
		syncFs.writeFileSync(modelsPath, JSON.stringify({}));
		await registry.refreshStatic();
		syncFs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					external: {
						baseUrl: "https://external.example.test/v1",
						api: "openai-completions",
						apiKey: "sk-external",
						models: [{ id: "external-model" }],
					},
				},
			}),
		);
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		expect(registry.find("external", "external-model")).toBeUndefined();
		await registry.refreshStatic();
		expect(registry.find("external", "external-model")).toBeDefined();
		expect(registry.getModelProfile("reserved")?.displayName).toBe("Concurrent");
	});

	it("a staged reload compares against the profiles a reserved write published", async () => {
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		// The reserved write created models.yml, so deleting it is no longer an unchanged snapshot.
		const missing = await registry.stageModelsConfigReload({ path: modelsPath, text: null, identity: "missing" });
		expect(missing.diagnostics.errors.map(String)).toEqual(["Error: Cannot delete an accepted models config"]);
		missing.rollback();
	});

	it("a staged reload sees a revert of a reserved profile write as a change", async () => {
		syncFs.writeFileSync(modelsPath, JSON.stringify({}));
		await registry.refreshStatic();
		const release = await registry.reserveSavedModelRestore("restoring-scope");
		try {
			await registry.saveCustomModelProfile("reserved", profile);
		} finally {
			release();
		}
		const written = await registry.stageModelsConfigReload({
			path: modelsPath,
			text: await Bun.file(modelsPath).text(),
			identity: "written",
		});
		expect(written.changed).toBe(false);
		written.rollback();
		const reverted = await registry.stageModelsConfigReload({
			path: modelsPath,
			text: JSON.stringify({}),
			identity: "reverted",
		});
		expect(reverted.changed).toBe(true);
		reverted.commit();
		reverted.finalize();
		expect(registry.getModelProfile("reserved")).toBeUndefined();
	});

	it("reloads a revision another writer commits after a reload read models.yml", async () => {
		const revision = (name: string, mtime: number) => {
			syncFs.writeFileSync(modelsPath, JSON.stringify({ profiles: { [name]: profile } }));
			syncFs.utimesSync(modelsPath, mtime, mtime);
		};
		const now = Math.floor(Date.now() / 1000);
		revision("first", now - 20);
		const tryLoad = ConfigFile.prototype.tryLoad;
		const loadSpy = spyOn(ConfigFile.prototype, "tryLoad").mockImplementationOnce(function (
			this: ConfigFile<unknown>,
		) {
			const loaded = tryLoad.call(this);
			// Another lock-respecting writer commits between this read and the reload's bookkeeping.
			revision("second", now - 10);
			return loaded;
		});
		restore.push(() => loadSpy.mockRestore());
		await registry.refreshStatic();
		expect(registry.getModelProfile("first")).toBeDefined();
		await registry.refreshStatic();
		expect(registry.getModelProfile("second")).toBeDefined();
		expect(registry.getModelProfile("first")).toBeUndefined();
	});
	it("does not rebuild for a revision another writer committed before a reload read it", async () => {
		const revision = (name: string, mtime: number) => {
			syncFs.writeFileSync(modelsPath, JSON.stringify({ profiles: { [name]: profile } }));
			syncFs.utimesSync(modelsPath, mtime, mtime);
		};
		const now = Math.floor(Date.now() / 1000);
		revision("first", now - 20);
		const getMtimeMs = ConfigFile.prototype.getMtimeMs;
		const mtimeSpy = spyOn(ConfigFile.prototype, "getMtimeMs").mockImplementationOnce(function (
			this: ConfigFile<unknown>,
		) {
			const observed = getMtimeMs.call(this);
			// Another writer commits after the reload samples the mtime but before it reads.
			revision("second", now - 10);
			return observed;
		});
		restore.push(() => mtimeSpy.mockRestore());
		await registry.refreshStatic();
		expect(registry.getModelProfile("second")).toBeDefined();
		const published = registry.getAll();
		await registry.refreshStatic();
		expect(registry.getAll()).toBe(published);
		// A later revert to the first revision is still a change.
		revision("first", now - 20);
		await registry.refreshStatic();
		expect(registry.getModelProfile("first")).toBeDefined();
		expect(registry.getModelProfile("second")).toBeUndefined();
	});
	it("rebuilds when a revision committed before a reload read it is reverted to the sampled mtime", async () => {
		const revision = (name: string, mtime: number) => {
			syncFs.writeFileSync(modelsPath, JSON.stringify({ profiles: { [name]: profile } }));
			syncFs.utimesSync(modelsPath, mtime, mtime);
		};
		const now = Math.floor(Date.now() / 1000);
		revision("first", now - 20);
		const getMtimeMs = ConfigFile.prototype.getMtimeMs;
		const mtimeSpy = spyOn(ConfigFile.prototype, "getMtimeMs").mockImplementationOnce(function (
			this: ConfigFile<unknown>,
		) {
			const observed = getMtimeMs.call(this);
			revision("second", now - 10);
			return observed;
		});
		restore.push(() => mtimeSpy.mockRestore());
		await registry.refreshStatic();
		expect(registry.getModelProfile("second")).toBeDefined();
		// The writer reverts to the sampled revision, mtime included, before any other refresh.
		revision("first", now - 20);
		await registry.refreshStatic();
		expect(registry.getModelProfile("first")).toBeDefined();
		expect(registry.getModelProfile("second")).toBeUndefined();
	});
});
