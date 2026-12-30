import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import {
	type GjcPluginRegistryEntry,
	loadEffectiveGjcPluginRegistry,
	readRegistry,
	sortRegistryEntries,
} from "../src/extensibility/gjc-plugins";
import {
	readEffectiveRegistryUnpersisted,
	updateRegistry,
	writeRegistry,
} from "../src/extensibility/gjc-plugins/registry";

const tempDirs: string[] = [];
const originalAgentDir = getAgentDir();

beforeEach(async () => {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-agent-"));
	tempDirs.push(agentDir);
	setAgentDir(agentDir);
});

afterEach(async () => {
	setAgentDir(originalAgentDir);
	for (const dir of tempDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

function entry(name: string, scope: "user" | "project", pluginRoot: string): GjcPluginRegistryEntry {
	return {
		name,
		version: "1.0.0",
		scope,
		enabled: true,
		pluginRoot,
		manifestPath: path.join(pluginRoot, "gajae-plugin.json"),
		manifestHash: "a".repeat(64),
		source: { kind: "path", uri: pluginRoot, resolvedAt: new Date().toISOString() },
		installedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		copiedFiles: [{ relativePath: "gajae-plugin.json", sha256: "a".repeat(64), bytes: 10 }],
		surfaces: {
			subskills: [],
			tools: [],
			hooks: [],
			mcps: [],
			systemAppendices: [],
			agentAppendices: [],
		},
		disabledSurfaceIds: [],
	};
}

describe("GJC plugin registry", () => {
	test("write/read round trips a project registry", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-"));
		tempDirs.push(cwd);
		await fs.mkdir(path.join(cwd, ".gjc", "gjc-plugins"), { recursive: true });

		await writeRegistry({ version: 1, scope: "project", plugins: [entry("b", "project", "/b")] }, cwd);
		const read = await readRegistry("project", cwd);
		expect(read.plugins.map(p => p.name)).toEqual(["b"]);
		expect(read.version).toBe(1);
	});

	test("readRegistry returns empty when missing", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-empty-"));
		tempDirs.push(cwd);
		const read = await readRegistry("project", cwd);
		expect(read.plugins).toEqual([]);
	});

	test("updateRegistry mutates under lock and stays sorted", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-update-"));
		tempDirs.push(cwd);
		await fs.mkdir(path.join(cwd, ".gjc", "gjc-plugins"), { recursive: true });

		await updateRegistry("project", cwd, entries => [...entries, entry("zeta", "project", "/zeta")]);
		await updateRegistry("project", cwd, entries => [...entries, entry("alpha", "project", "/alpha")]);

		const read = await readRegistry("project", cwd);
		expect(read.plugins.map(p => p.name)).toEqual(["alpha", "zeta"]);
	});

	test("sortRegistryEntries orders user before project, then name, then path", () => {
		const sorted = sortRegistryEntries([
			entry("z", "user", "/z"),
			entry("a", "project", "/a"),
			entry("a", "user", "/a2"),
			entry("a", "user", "/a1"),
		]);
		expect(sorted.map(e => `${e.scope}:${e.name}:${e.pluginRoot}`)).toEqual([
			"user:a:/a1",
			"user:a:/a2",
			"user:z:/z",
			"project:a:/a",
		]);
	});

	test("loadEffectiveGjcPluginRegistry merges project entries deterministically", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-eff-"));
		tempDirs.push(cwd);
		await fs.mkdir(path.join(cwd, ".gjc", "gjc-plugins"), { recursive: true });
		await writeRegistry(
			{
				version: 1,
				scope: "project",
				plugins: [entry("p2", "project", "/p2"), entry("p1", "project", "/p1")],
			},
			cwd,
		);
		const effective = await loadEffectiveGjcPluginRegistry(cwd);
		const projectNames = effective.filter(e => e.scope === "project").map(e => e.name);
		expect(projectNames).toEqual(["p1", "p2"]);
	});

	test("loadEffectiveGjcPluginRegistry excludes project entries when the host disables project plugins", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-no-project-"));
		tempDirs.push(cwd);
		await fs.mkdir(path.join(cwd, ".gjc", "gjc-plugins"), { recursive: true });
		await writeRegistry(
			{ version: 1, scope: "project", plugins: [entry("project-only", "project", "/project")] },
			cwd,
		);
		const previous = process.env.GJC_DISABLE_PROJECT_PLUGINS;
		process.env.GJC_DISABLE_PROJECT_PLUGINS = "1";
		try {
			expect(await loadEffectiveGjcPluginRegistry(cwd)).toEqual([]);
		} finally {
			if (previous === undefined) delete process.env.GJC_DISABLE_PROJECT_PLUGINS;
			else process.env.GJC_DISABLE_PROJECT_PLUGINS = previous;
		}
	});

	test("GJC_DISABLE_PROJECT_PLUGINS preserves user entries and overrides includeProject", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-env-user-"));
		tempDirs.push(cwd);
		await fs.mkdir(path.join(cwd, ".gjc", "gjc-plugins"), { recursive: true });
		await writeRegistry({ version: 1, scope: "user", plugins: [entry("user-only", "user", "/user")] }, cwd);
		await writeRegistry(
			{ version: 1, scope: "project", plugins: [entry("project-only", "project", "/project")] },
			cwd,
		);
		const previous = process.env.GJC_DISABLE_PROJECT_PLUGINS;
		process.env.GJC_DISABLE_PROJECT_PLUGINS = "1";
		try {
			const excluded = await loadEffectiveGjcPluginRegistry(cwd);
			expect(excluded.map(e => `${e.scope}:${e.name}`)).toEqual(["user:user-only"]);

			const forced = await loadEffectiveGjcPluginRegistry(cwd, { includeProject: true });
			expect(forced.map(e => `${e.scope}:${e.name}`)).toEqual(["user:user-only"]);
			await updateRegistry("project", cwd, entries => [...entries, entry("second", "project", "/second")]);
			const stored = await readRegistry("project", cwd, { migrate: false });
			expect(stored.plugins.map(plugin => plugin.name)).toEqual(["project-only", "second"]);
			expect(await loadEffectiveGjcPluginRegistry(cwd)).toEqual(excluded);
		} finally {
			if (previous === undefined) delete process.env.GJC_DISABLE_PROJECT_PLUGINS;
			else process.env.GJC_DISABLE_PROJECT_PLUGINS = previous;
		}
		const defaults = await loadEffectiveGjcPluginRegistry(cwd);
		expect(defaults.map(e => `${e.scope}:${e.name}`)).toEqual([
			"user:user-only",
			"project:project-only",
			"project:second",
		]);
	});

	test("loadEffectiveGjcPluginRegistry excludes project entries while preserving user entries", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-exclude-"));
		tempDirs.push(cwd);
		await fs.mkdir(path.join(cwd, ".gjc", "gjc-plugins"), { recursive: true });
		await writeRegistry({ version: 1, scope: "user", plugins: [entry("u1", "user", "/u1")] }, cwd);
		await writeRegistry({ version: 1, scope: "project", plugins: [entry("p1", "project", "/p1")] }, cwd);

		const excluded = await loadEffectiveGjcPluginRegistry(cwd, { excludeProjectScope: true });
		expect(excluded.map(e => `${e.scope}:${e.name}`)).toEqual(["user:u1"]);

		const defaults = await loadEffectiveGjcPluginRegistry(cwd);
		expect(defaults.map(e => `${e.scope}:${e.name}`)).toEqual(["user:u1", "project:p1"]);
	});

	test("excludeProjectScope skips project registry reads and legacy discovery before touching the project root", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-exclude-discovery-"));
		tempDirs.push(cwd);
		const projectRoot = path.join(cwd, ".gjc", "gjc-plugins");
		await fs.mkdir(path.join(projectRoot, "broken-legacy"), { recursive: true });
		await writeRegistry({ version: 1, scope: "user", plugins: [entry("u1", "user", "/u1")] }, cwd);
		// A corrupt project registry would fail any read, and a broken legacy directory would be discovered.
		await fs.writeFile(path.join(projectRoot, "registry.json"), "{not-json");

		expect(await readRegistry("project", cwd, { excludeProjectScope: true })).toMatchObject({
			scope: "project",
			plugins: [],
		});
		const effective = await loadEffectiveGjcPluginRegistry(cwd, { excludeProjectScope: true });
		expect(effective.map(e => `${e.scope}:${e.name}`)).toEqual(["user:u1"]);
		await expect(loadEffectiveGjcPluginRegistry(cwd)).rejects.toThrow("Corrupt GJC plugin registry");
	});

	test("readEffectiveRegistryUnpersisted honors excludeProjectScope for project scope", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-registry-effective-exclude-"));
		tempDirs.push(cwd);
		const projectRoot = path.join(cwd, ".gjc", "gjc-plugins");
		await fs.mkdir(projectRoot, { recursive: true });
		await fs.writeFile(path.join(projectRoot, "registry.json"), "{not-json");

		expect(await readEffectiveRegistryUnpersisted("project", cwd, { excludeProjectScope: true })).toMatchObject({
			scope: "project",
			plugins: [],
		});
		await expect(readEffectiveRegistryUnpersisted("project", cwd)).rejects.toThrow("Corrupt GJC plugin registry");
	});
});
