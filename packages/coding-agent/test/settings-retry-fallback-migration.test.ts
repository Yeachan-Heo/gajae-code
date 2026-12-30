import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withFileLock } from "@gajae-code/coding-agent/config/file-lock";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { validateSettingPatch } from "@gajae-code/coding-agent/config/settings-schema";
import { logger } from "@gajae-code/utils";
import { YAML } from "bun";

let root = "";

async function writeGlobal(value: Record<string, unknown>): Promise<void> {
	await fs.mkdir(root, { recursive: true });
	await Bun.write(path.join(root, "config.yml"), YAML.stringify(value, null, 2));
}

async function readGlobal(): Promise<Record<string, unknown>> {
	return YAML.parse(await Bun.file(path.join(root, "config.yml")).text()) as Record<string, unknown>;
}

async function readGlobalFallbackChains(): Promise<unknown> {
	const retry = (await readGlobal()).retry;
	return retry && typeof retry === "object" && !Array.isArray(retry)
		? (retry as Record<string, unknown>).fallbackChains
		: undefined;
}

beforeEach(async () => {
	resetSettingsForTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-retry-fallback-migration-"));
});

afterEach(async () => {
	resetSettingsForTest();
	await fs.rm(root, { recursive: true, force: true });
});

describe("retry.fallbackChains migration", () => {
	test("migrates a global legacy tail after its effective primary and removes legacy keys", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: { fallbackChains: { default: ["global/tail", "global/head", "global/tail-2"] } },
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["global/head", "global/tail", "global/tail-2"]);
		expect((await readGlobal()).retry).toBeUndefined();
	});

	test("normalizes a project-owned legacy tail only in memory", async () => {
		await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(root, ".cursor", "settings.json"),
			JSON.stringify({
				modelRoles: { default: "project/head" },
				retry: { fallbackChains: { default: ["project/tail"] } },
			}),
		);

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["project/head", "project/tail"]);
	});

	test("retains a global legacy tail when a project head owns the migrated chain across reloads", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: { fallbackChains: { default: ["global/tail"] } },
		});
		await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(root, ".cursor", "settings.json"),
			JSON.stringify({ modelRoles: { default: "project/head" } }),
		);

		const first = await Settings.init({ agentDir: root, cwd: root });
		expect(first.getModelRole("default")).toEqual(["project/head", "global/tail"]);
		expect(await readGlobalFallbackChains()).toEqual({ default: ["global/tail"] });

		resetSettingsForTest();
		const second = await Settings.init({ agentDir: root, cwd: root });
		expect(second.getModelRole("default")).toEqual(["project/head", "global/tail"]);
		expect(await readGlobalFallbackChains()).toEqual({ default: ["global/tail"] });
	});

	test("retains a global legacy tail when runtime overrides own the migrated chain across reloads", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: { fallbackChains: { default: ["global/tail"] } },
		});
		const overrides = {
			modelRoles: { default: "override/head" },
		} as never;

		const first = await Settings.init({ agentDir: root, cwd: root, overrides });
		expect(first.getModelRole("default")).toEqual(["override/head", "global/tail"]);
		expect((await readGlobal()).modelRoles).toEqual({ default: "global/head" });
		expect(await readGlobalFallbackChains()).toEqual({ default: ["global/tail"] });

		resetSettingsForTest();
		const second = await Settings.init({ agentDir: root, cwd: root, overrides });
		expect(second.getModelRole("default")).toEqual(["override/head", "global/tail"]);
		expect(await readGlobalFallbackChains()).toEqual({ default: ["global/tail"] });
	});

	test("preserves retry.fallbackRevertPolicy while an active migrated project chain depends on it", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { default: ["global/tail"] },
			},
		});
		await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(root, ".cursor", "settings.json"),
			JSON.stringify({ modelRoles: { default: "project/head" } }),
		);

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["project/head", "global/tail"]);
		expect(await readGlobalFallbackChains()).toEqual({ default: ["global/tail"] });
		expect((await readGlobal()).retry).toMatchObject({ fallbackRevertPolicy: "never" });

		await settings.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: "global/new" } },
		]);
		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new" });
		expect(durable.retry).toEqual({
			fallbackRevertPolicy: "never",
			fallbackChains: { default: ["global/tail"] },
		});
		expect(durable.legacyFallbackTails).toEqual({ default: ["global/tail"] });
		expect(settings.getModelRole("default")).toEqual(["project/head", "global/tail"]);
		expect(settings.get("retry.fallbackRevertPolicy")).toBe("never");

		resetSettingsForTest();
		const restarted = await Settings.init({ agentDir: root, cwd: root });
		expect(restarted.getModelRole("default")).toEqual(["project/head", "global/tail"]);
		expect(restarted.get("retry.fallbackRevertPolicy")).toBe("never");
	});

	test("preserves an explicit project retry.fallbackRevertPolicy across a runtime global-tail removal", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: { fallbackChains: { default: ["global/tail"] } },
		});
		await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(root, ".cursor", "settings.json"),
			JSON.stringify({
				modelRoles: { default: "project/head" },
				retry: { fallbackRevertPolicy: "never" },
			}),
		);

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["project/head", "global/tail"]);
		expect(settings.get("retry.fallbackRevertPolicy")).toBe("never");

		await settings.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: "global/new" } },
		]);
		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new" });
		expect(durable.retry).toEqual({ fallbackChains: { default: ["global/tail"] } });
		expect(settings.getModelRole("default")).toEqual(["project/head", "global/tail"]);
		expect(settings.get("retry.fallbackRevertPolicy")).toBe("never");
	});

	test("preserves an explicit override retry.fallbackRevertPolicy while the migrated chain stays active", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: { fallbackChains: { default: ["global/tail"] } },
		});
		await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(root, ".cursor", "settings.json"),
			JSON.stringify({ modelRoles: { default: "project/head" } }),
		);

		const settings = await Settings.init({
			agentDir: root,
			cwd: root,
			overrides: { "retry.fallbackRevertPolicy": "never" },
		});
		expect(settings.getModelRole("default")).toEqual(["project/head", "global/tail"]);
		expect(settings.get("retry.fallbackRevertPolicy")).toBe("never");

		await settings.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: "global/new" } },
		]);
		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new" });
		expect(durable.retry).toEqual({ fallbackChains: { default: ["global/tail"] } });
		expect(settings.getModelRole("default")).toEqual(["project/head", "global/tail"]);
		expect(settings.get("retry.fallbackRevertPolicy")).toBe("never");
	});

	test("clears retry.fallbackRevertPolicy after replacing a global-only migrated chain across reload", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { default: ["global/tail"] },
			},
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["global/head", "global/tail"]);
		expect(await readGlobalFallbackChains()).toBeUndefined();
		expect((await readGlobal()).retry).toEqual({ fallbackRevertPolicy: "never" });

		await settings.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: "global/new" } },
		]);
		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new" });
		expect(durable.retry).toBeUndefined();

		resetSettingsForTest();
		const reloaded = await Settings.init({ agentDir: root, cwd: root });
		expect(reloaded.getModelRole("default")).toBe("global/new");
		expect(reloaded.getGlobal("retry.fallbackRevertPolicy")).toBeUndefined();
	});

	test("clears retry.fallbackRevertPolicy after a restart and role replacement", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { default: ["global/tail"] },
			},
		});

		const first = await Settings.init({ agentDir: root, cwd: root });
		expect(first.getModelRole("default")).toEqual(["global/head", "global/tail"]);
		expect(await readGlobalFallbackChains()).toBeUndefined();
		expect((await readGlobal()).retry).toEqual({ fallbackRevertPolicy: "never" });

		resetSettingsForTest();
		const restarted = await Settings.init({ agentDir: root, cwd: root });
		expect(restarted.getModelRole("default")).toEqual(["global/head", "global/tail"]);
		expect(restarted.getGlobal("retry.fallbackRevertPolicy")).toBe("never");

		await restarted.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: "global/new" } },
		]);
		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new" });
		expect(durable.retry).toBeUndefined();

		resetSettingsForTest();
		const reloaded = await Settings.init({ agentDir: root, cwd: root });
		expect(reloaded.getModelRole("default")).toBe("global/new");
		expect(reloaded.getGlobal("retry.fallbackRevertPolicy")).toBeUndefined();
	});

	test("preserves fallbackRevertPolicy for a user-authored multi-selector chain without legacy provenance", async () => {
		await writeGlobal({
			modelRoles: { default: ["old/head", "old/tail"] },
			retry: { fallbackRevertPolicy: "never" },
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["old/head", "old/tail"]);
		const initial = await readGlobal();
		expect(initial.modelRoles).toEqual({ default: ["old/head", "old/tail"] });
		expect(initial.retry).toEqual({ fallbackRevertPolicy: "never" });
		expect(initial.legacyFallbackTails).toBeUndefined();

		await settings.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: ["new/head", "new/tail"] } },
		]);
		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: ["new/head", "new/tail"] });
		expect(durable.retry).toEqual({ fallbackRevertPolicy: "never" });
		expect(settings.get("retry.fallbackRevertPolicy")).toBe("never");

		resetSettingsForTest();
		const reloaded = await Settings.init({ agentDir: root, cwd: root });
		expect(reloaded.getModelRole("default")).toEqual(["new/head", "new/tail"]);
		expect(reloaded.getGlobal("retry.fallbackRevertPolicy")).toBe("never");
	});

	test("keeps fallbackRevertPolicy across restart until the last migrated role is replaced", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head", executor: "global/executor-head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: {
					default: ["global/tail"],
					executor: ["global/executor-tail"],
				},
			},
		});

		const first = await Settings.init({ agentDir: root, cwd: root });
		expect(first.getModelRole("default")).toEqual(["global/head", "global/tail"]);
		expect(first.getModelRole("executor")).toEqual(["global/executor-head", "global/executor-tail"]);
		expect((await readGlobal()).retry).toEqual({ fallbackRevertPolicy: "never" });

		resetSettingsForTest();
		const restarted = await Settings.init({ agentDir: root, cwd: root });
		await restarted.commitAtomicBatchWithCurrent(async () => [
			{
				path: "modelRoles",
				op: "set",
				value: { default: "global/new", executor: ["global/executor-head", "global/executor-tail"] },
			},
		]);

		let durable = await readGlobal();
		expect(durable.modelRoles).toEqual({
			default: "global/new",
			executor: ["global/executor-head", "global/executor-tail"],
		});
		expect(durable.retry).toEqual({ fallbackRevertPolicy: "never" });

		await restarted.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: "global/new", executor: "global/executor-new" } },
		]);
		durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new", executor: "global/executor-new" });
		expect(durable.retry).toBeUndefined();
	});

	test("atomic batch removes legacy retry fields without overlapping a sibling retry update", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { default: ["global/tail"] },
			},
		});
		await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(root, ".cursor", "settings.json"),
			JSON.stringify({ modelRoles: { default: "project/head" } }),
		);

		const settings = await Settings.init({ agentDir: root, cwd: root });
		settings.override("modelRoles", { default: "override/new" });

		await settings.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: "global/new" } },
			{ path: "retry.requestMaxRetries", op: "set", value: 5 },
		]);
		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new" });
		expect(durable.retry).toEqual({ requestMaxRetries: 5 });
		expect(settings.getModelRole("default")).toBe("override/new");
	});

	test("clears retry.fallbackRevertPolicy when no active migrated chain depends on it", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { default: ["global/tail"] },
			},
		});
		await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(root, ".cursor", "settings.json"),
			JSON.stringify({ modelRoles: { default: "project/head" } }),
		);

		const settings = await Settings.init({ agentDir: root, cwd: root });
		settings.override("modelRoles", { default: "override/new" });
		expect(settings.getModelRole("default")).toBe("override/new");

		await settings.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: "global/new" } },
		]);
		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new" });
		expect(durable.retry).toBeUndefined();
		expect(settings.getModelRole("default")).toBe("override/new");
	});

	test("normalizes the cloned cwd after loading its project settings", async () => {
		const clonedCwd = path.join(root, "cloned");
		await writeGlobal({
			retry: { fallbackChains: { default: ["global/tail"] } },
		});
		await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(root, ".cursor", "settings.json"),
			JSON.stringify({ modelRoles: { default: "first/head" } }),
		);
		await fs.mkdir(path.join(clonedCwd, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(clonedCwd, ".cursor", "settings.json"),
			JSON.stringify({ modelRoles: { default: "cloned/head" } }),
		);

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["first/head", "global/tail"]);
		const cloned = await settings.cloneForCwd(clonedCwd);
		expect(cloned.getModelRole("default")).toEqual(["cloned/head", "global/tail"]);
	});

	test("is idempotent across reloads", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: { fallbackChains: { default: ["global/tail"] } },
		});
		const first = await Settings.init({ agentDir: root, cwd: root });
		expect(first.getModelRole("default")).toEqual(["global/head", "global/tail"]);
		const firstFile = await Bun.file(path.join(root, "config.yml")).text();

		resetSettingsForTest();
		const second = await Settings.init({ agentDir: root, cwd: root });
		expect(second.getModelRole("default")).toEqual(["global/head", "global/tail"]);
		expect(await Bun.file(path.join(root, "config.yml")).text()).toBe(firstFile);
	});

	test("does not replay stale modelRoles after a competing writer completes the migration", async () => {
		const configPath = path.join(root, "config.yml");
		await writeGlobal({
			modelRoles: { default: "legacy/head" },
			retry: { fallbackChains: { default: ["legacy/tail"] } },
		});

		let writerA: Promise<Settings>;
		await withFileLock(configPath, async () => {
			writerA = Settings.init({ agentDir: root, cwd: root });
			// Let writer A load the legacy snapshot and block attempting its writeback.
			await Bun.sleep(100);
			await Bun.write(configPath, YAML.stringify({ modelRoles: { default: "writer-b/newer" } }, null, 2));
		});

		await writerA!;
		expect((await readGlobal()).modelRoles).toEqual({ default: "writer-b/newer" });
		expect(await readGlobalFallbackChains()).toBeUndefined();
	});

	test("warns once for unmigratable entries while suppressing all legacy keys", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: { fallbackChains: { default: [123] } },
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toBe("global/head");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not be migrated"));
		expect((await readGlobal()).retry).toBeUndefined();
	});

	test("still migrates a malformed marker that normalizes to the current version", async () => {
		// A `2.5` marker normalizes to the CURRENT version, so it is not a future
		// schema: reading it raw here would skip legacy fallback migration entirely
		// while the migration registry treated the same file as current.
		await writeGlobal({
			configSchemaVersion: 2.5,
			modelRoles: { default: "global/head" },
			retry: { fallbackChains: { default: ["global/tail"] } },
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		// The legacy tail folded into the role chain and the legacy key is gone:
		// proof the fallback migration was not skipped as a future schema.
		expect(settings.getModelRole("default")).toEqual(["global/head", "global/tail"]);
		expect((await readGlobal()).retry).toBeUndefined();
	});

	test("does not rewrite a config from a newer schema version", async () => {
		const futureConfig = {
			configSchemaVersion: 3,
			modelRoles: { default: "future/head" },
			retry: { fallbackChains: { default: ["future/tail"] } },
		};
		await writeGlobal(futureConfig);

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toBe("future/head");
		await settings.cloneForCwd(root);
		expect(await readGlobal()).toEqual(futureConfig);
	});
});

describe("post-migration ordinary saves", () => {
	test("persists a later modelRoles change after the initial migration flush", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: { fallbackChains: { default: ["global/tail"] } },
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["global/head", "global/tail"]);

		settings.set("modelRoles", { default: "user/new-choice" });
		await settings.flush();

		const persisted = await readGlobal();
		expect((persisted.modelRoles as Record<string, unknown>).default).toBe("user/new-choice");
	});

	test("retires retry.fallbackRevertPolicy after setModelRole replacement and restart", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { default: ["global/tail"] },
			},
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["global/head", "global/tail"]);

		settings.setModelRole("default", "global/new");
		await settings.flush();

		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new" });
		expect(durable.retry).toBeUndefined();
		expect(durable.legacyFallbackTails).toBeUndefined();

		resetSettingsForTest();
		const restarted = await Settings.init({ agentDir: root, cwd: root });
		expect(restarted.getModelRole("default")).toBe("global/new");
		expect(restarted.getGlobal("retry.fallbackRevertPolicy")).toBeUndefined();
	});

	test("reconciles provenance and policy when set replaces modelRoles wholesale", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { default: ["global/tail"] },
			},
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		settings.set("modelRoles", { default: "global/new" });
		await settings.flush();

		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new" });
		expect(durable.retry).toBeUndefined();
		expect(durable.legacyFallbackTails).toBeUndefined();
	});

	test("preserves fallbackRevertPolicy when a role write replaces a migrated chain with another fallback", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { default: ["global/tail"] },
			},
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.getModelRole("default")).toEqual(["global/head", "global/tail"]);

		await settings.commitAtomicBatchWithCurrent(async () => [
			{ path: "modelRoles", op: "set", value: { default: ["new/head", "manual/tail"] } },
		]);

		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: ["new/head", "manual/tail"] });
		expect(durable.retry).toEqual({ fallbackRevertPolicy: "never" });
		expect(durable.legacyFallbackTails).toBeUndefined();
		expect(settings.get("retry.fallbackRevertPolicy")).toBe("never");

		resetSettingsForTest();
		const restarted = await Settings.init({ agentDir: root, cwd: root });
		expect(restarted.getModelRole("default")).toEqual(["new/head", "manual/tail"]);
		expect(restarted.get("retry.fallbackRevertPolicy")).toBe("never");
	});

	test("preserves fallbackRevertPolicy when setModelRole replaces a migrated chain with another fallback", async () => {
		await writeGlobal({
			modelRoles: { default: "global/head" },
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { default: ["global/tail"] },
			},
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		settings.setModelRole("default", ["new/head", "manual/tail"]);
		await settings.flush();

		const durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: ["new/head", "manual/tail"] });
		expect(durable.retry).toEqual({ fallbackRevertPolicy: "never" });
		expect(durable.legacyFallbackTails).toBeUndefined();
	});
});

describe("base-version partial migration upgrade", () => {
	test("preserves retained project tails and recovered base-folded provenance across restart", async () => {
		await writeGlobal({
			modelRoles: {
				default: ["global/head", "global/tail"],
				executor: "global/exec",
			},
			retry: {
				fallbackRevertPolicy: "never",
				fallbackChains: { executor: ["global/executor-tail"] },
			},
		});
		await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
		await Bun.write(
			path.join(root, ".cursor", "settings.json"),
			JSON.stringify({ modelRoles: { executor: "project/head" } }),
		);

		const first = await Settings.init({ agentDir: root, cwd: root });
		expect(first.getModelRole("default")).toEqual(["global/head", "global/tail"]);
		expect(first.getModelRole("executor")).toEqual(["project/head", "global/executor-tail"]);
		let durable = await readGlobal();
		expect(durable.modelRoles).toEqual({
			default: ["global/head", "global/tail"],
			executor: "global/exec",
		});
		expect(durable.retry).toEqual({
			fallbackRevertPolicy: "never",
			fallbackChains: { executor: ["global/executor-tail"] },
		});
		expect(durable.legacyFallbackTails).toEqual({
			default: ["global/tail"],
			executor: ["global/executor-tail"],
		});

		await first.commitAtomicBatchWithCurrent(async () => [
			{
				path: "modelRoles",
				op: "set",
				value: { default: ["global/head", "global/tail"], executor: "global/new" },
			},
		]);
		durable = await readGlobal();
		expect(durable.modelRoles).toEqual({
			default: ["global/head", "global/tail"],
			executor: "global/new",
		});
		expect(durable.retry).toEqual({
			fallbackRevertPolicy: "never",
			fallbackChains: { executor: ["global/executor-tail"] },
		});
		expect(durable.legacyFallbackTails).toEqual({
			default: ["global/tail"],
			executor: ["global/executor-tail"],
		});

		resetSettingsForTest();
		const restarted = await Settings.init({ agentDir: root, cwd: root });
		expect(restarted.getModelRole("default")).toEqual(["global/head", "global/tail"]);
		expect(restarted.getModelRole("executor")).toEqual(["project/head", "global/executor-tail"]);

		await restarted.commitAtomicBatchWithCurrent(async () => [
			{
				path: "modelRoles",
				op: "set",
				value: { default: "global/new-default", executor: "global/exec" },
			},
		]);
		durable = await readGlobal();
		expect(durable.retry).toEqual({
			fallbackRevertPolicy: "never",
			fallbackChains: { executor: ["global/executor-tail"] },
		});
		expect(durable.legacyFallbackTails).toEqual({ executor: ["global/executor-tail"] });

		restarted.override("modelRoles", { executor: "override/new" });
		await restarted.commitAtomicBatchWithCurrent(async () => [
			{
				path: "modelRoles",
				op: "set",
				value: { default: "global/new-default", executor: "global/new" },
			},
		]);
		durable = await readGlobal();
		expect(durable.modelRoles).toEqual({ default: "global/new-default", executor: "global/new" });
		expect(durable.retry).toBeUndefined();
		expect(durable.legacyFallbackTails).toBeUndefined();
	});
});

describe("legacy fallback provenance patch ingress", () => {
	test("rejects legacyFallbackTails at generic config.patch validation", () => {
		const detail =
			"Legacy fallback-tail provenance is internal to settings migration and cannot be patched generically.";
		expect(validateSettingPatch({ legacyFallbackTails: { default: ["global/tail"] } })).toEqual([
			{ path: "legacyFallbackTails", detail },
		]);
		expect(validateSettingPatch({ "legacyFallbackTails.default": ["global/tail"] })).toEqual([
			{ path: "legacyFallbackTails.default", detail },
		]);
	});

	test("rejects direct Settings mutation of legacyFallbackTails at every public ingress", async () => {
		await writeGlobal({ modelRoles: { default: "global/head" } });
		const settings = await Settings.init({ agentDir: root, cwd: root });
		const provenance = { default: ["global/tail"] };
		const error =
			"Setting legacyFallbackTails is internal to settings migration and cannot be modified through the public Settings API.";

		expect(() => settings.set("legacyFallbackTails" as never, provenance as never)).toThrow(error);
		expect(() => settings.set("legacyFallbackTails.default" as never, ["global/tail"] as never)).toThrow(
			"Setting legacyFallbackTails.default is internal to settings migration and cannot be modified through the public Settings API.",
		);
		expect(() => settings.unset("legacyFallbackTails" as never)).toThrow(error);
		expect(() => settings.override("legacyFallbackTails" as never, provenance as never)).toThrow(error);
		expect(() => settings.clearOverride("legacyFallbackTails" as never)).toThrow(error);
		expect(() => Settings.isolated({ legacyFallbackTails: provenance } as never)).toThrow(error);
		expect(() => Settings.isolated({}, { overrides: { legacyFallbackTails: provenance } as never })).toThrow(error);
		await expect(
			settings.commitAtomicBatch([{ path: "legacyFallbackTails" as never, op: "set", value: provenance }]),
		).rejects.toThrow(error);
		await expect(
			settings.commitAtomicBatchWithCurrent(() => [
				{ path: "legacyFallbackTails" as never, op: "set", value: provenance },
			]),
		).rejects.toThrow(error);
		await settings.flush();

		expect((await readGlobal()).legacyFallbackTails).toBeUndefined();
	});
});

describe("selector record load-time sanitation", () => {
	test("replaces whole-record malformed selector settings on load", async () => {
		await writeGlobal({
			modelRoles: null,
			task: { agentModelOverrides: ["not", "a", "record"] },
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.get("modelRoles")).toEqual({});
		expect(settings.get("task.agentModelOverrides")).toEqual({});
	});

	test("drops invalid members while keeping valid selector values on load", async () => {
		await writeGlobal({
			modelRoles: { default: "a/b", broken: {}, empty: [], blank: "  " },
			task: { agentModelOverrides: { executor: ["a/b", "c/d"], bad: 42 } },
		});

		const settings = await Settings.init({ agentDir: root, cwd: root });
		expect(settings.get("modelRoles")).toEqual({ default: "a/b" });
		expect(settings.get("task.agentModelOverrides")).toEqual({ executor: ["a/b", "c/d"] });
	});
});
