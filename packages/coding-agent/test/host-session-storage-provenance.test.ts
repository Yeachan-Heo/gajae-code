/**
 * The host session storage module selects code executed in the broker and session hosts, so a
 * project `.env` must not choose it. Only a trusted operator environment can configure it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { directoryCaseSensitive } from "@gajae-code/natives";
import { brokerSpawnEnvironmentForTest } from "../src/sdk/broker/ensure";
import {
	hostSessionStorageBindingsMatch,
	hostSessionStorageModuleSpecifiersMatch,
	hostSessionStorageProviderBindingMatches,
	isValidHostSessionStorageModuleSpecifier,
	normalizeHostSessionStorageModuleSpecifier,
} from "../src/session/host-session-storage";

const ENV = "GJC_SESSION_STORAGE_MODULE";
const REJECTED_ENV = "GJC_SESSION_STORAGE_MODULE_REJECTED";
const MARKER_ENV = "GJC_TEST_HOST_STORAGE_IMPORT_MARKER";
const MODULE = path.join(import.meta.dir, "fixtures", "host-session-storage-marker-module.ts");
const HOST_STORAGE = path.join(import.meta.dir, "../src/session/host-session-storage.ts");
const tempDirs: string[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0).reverse()) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-host-storage-provenance-")));
	tempDirs.push(dir);
	return dir;
}

async function probe(options: {
	projectEnv?: string;
	projectEnvDirectory?: boolean;
	inherited?: string;
	autoload: boolean;
}): Promise<{ result: string; marker: boolean }> {
	const root = await tempDir();
	const home = await tempDir();
	const agentDir = await tempDir();
	const marker = path.join(root, "imported.marker");
	const script = path.join(root, "probe.ts");
	await fs.writeFile(
		script,
		`import { loadHostSessionStorage } from ${JSON.stringify(HOST_STORAGE)};
const pending = loadHostSessionStorage();
const result = pending ? await pending.then(() => "loaded", () => "error") : "unset";
console.log(JSON.stringify({ result }));
`,
	);
	if (options.projectEnvDirectory) await fs.mkdir(path.join(root, ".env"));
	else if (options.projectEnv !== undefined) await fs.writeFile(path.join(root, ".env"), options.projectEnv);
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined) env[name] = value;
	}
	delete env[ENV];
	delete env[MARKER_ENV];
	delete env.NODE_ENV;
	delete env.BUN_ENV;
	env.HOME = home;
	env.USERPROFILE = home;
	env.GJC_CODING_AGENT_DIR = agentDir;
	env[MARKER_ENV] = marker;
	if (options.inherited !== undefined) env[ENV] = options.inherited;
	const args = options.autoload ? [script] : ["--no-env-file", script];
	const proc = Bun.spawn([process.execPath, ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (code !== 0) throw new Error(`probe exited ${code}: ${stderr}`);
	const result = (JSON.parse(stdout.trim()) as { result: string }).result;
	const markerExists = await fs.stat(marker).then(
		() => true,
		() => false,
	);
	return { result, marker: markerExists };
}

describe.each([
	["Bun dotenv autoload", true],
	["no dotenv autoload", false],
] as const)("host session storage module provenance (%s)", (_label, autoload) => {
	it("refuses a project-dotenv module path before importing it", async () => {
		expect(await probe({ projectEnv: `${ENV}=${MODULE}\n`, autoload })).toEqual({
			result: "unset",
			marker: false,
		});
	});

	it("keeps a scrubbed operator path rejected when the shell exports the same value", async () => {
		expect(await probe({ projectEnv: `${ENV}=${MODULE}\n`, inherited: MODULE, autoload })).toEqual({
			result: "error",
			marker: false,
		});
	});

	it("keeps a scrubbed operator path rejected when the project declaration is dynamic", async () => {
		expect(await probe({ projectEnv: `${ENV}=$PROJECT_MODULE_PATH\n`, inherited: MODULE, autoload })).toEqual({
			result: "error",
			marker: false,
		});
	});

	it("loads a trusted operator module path the project does not declare", async () => {
		expect(await probe({ inherited: MODULE, autoload })).toEqual({ result: "loaded", marker: true });
	});

	it("loads a trusted operator module named by a case-insensitive file URL", async () => {
		const fileUrl = pathToFileURL(MODULE).href.replace(/^file:/iu, "FILE:");
		expect(await probe({ inherited: fileUrl, autoload })).toEqual({ result: "loaded", marker: true });
	});

	it("ignores a lowercase project dotenv rejection marker with no module configured", async () => {
		expect(await probe({ projectEnv: `${REJECTED_ENV.toLowerCase()}=1\n`, autoload })).toEqual({
			result: "unset",
			marker: false,
		});
	});

	it("ignores a project dotenv rejection marker with no module configured", async () => {
		expect(await probe({ projectEnv: `${REJECTED_ENV}=1\n`, autoload })).toEqual({
			result: "unset",
			marker: false,
		});
	});

	it("rejects a file URL query before importing the module", async () => {
		expect(await probe({ inherited: `${pathToFileURL(MODULE).href}?backend=sealed`, autoload })).toEqual({
			result: "error",
			marker: false,
		});
	});

	it("rejects a file URL fragment before importing the module", async () => {
		expect(await probe({ inherited: `${pathToFileURL(MODULE).href}#sealed`, autoload })).toEqual({
			result: "error",
			marker: false,
		});
	});

	it("loads a trusted operator module path that overrides a different project declaration", async () => {
		expect(
			await probe({
				projectEnv: `${ENV}=${path.join(os.tmpdir(), "project-selected-module.ts")}\n`,
				inherited: MODULE,
				autoload,
			}),
		).toEqual({ result: "loaded", marker: true });
	});

	it("fails closed when project dotenv provenance is incomplete", async () => {
		expect(await probe({ projectEnvDirectory: true, inherited: MODULE, autoload })).toEqual({
			result: "error",
			marker: false,
		});
	});
});

it("rejects file URL query and fragment specifiers and keeps them distinct from the unsuffixed module", () => {
	const base = pathToFileURL(MODULE).href;
	expect(isValidHostSessionStorageModuleSpecifier(base)).toBe(true);
	expect(isValidHostSessionStorageModuleSpecifier(`${base}?backend=sealed`)).toBe(false);
	expect(isValidHostSessionStorageModuleSpecifier(`${base}#sealed`)).toBe(false);
	expect(normalizeHostSessionStorageModuleSpecifier(`${base}?backend=sealed`)).not.toBe(
		normalizeHostSessionStorageModuleSpecifier(base),
	);
});

describe("host session storage module specifier matching", () => {
	function withPlatform<T>(platform: NodeJS.Platform, body: () => T): T {
		const original = process.platform;
		Object.defineProperty(process, "platform", { value: platform, configurable: true });
		try {
			return body();
		} finally {
			Object.defineProperty(process, "platform", { value: original, configurable: true });
		}
	}

	it("matches equivalent normalized spellings on every platform", async () => {
		const root = await tempDir();
		const file = path.join(root, "Store.ts");
		await fs.writeFile(file, "export default 1;\n");
		expect(hostSessionStorageModuleSpecifiersMatch(file, pathToFileURL(file).href)).toBe(true);
		expect(hostSessionStorageModuleSpecifiersMatch(file, file)).toBe(true);
	});

	it("folds Windows UNC server-root casing while keeping different roots distinct", () => {
		// A file URL's hostname is lowercased by the URL parser, so its file path has a lowercased
		// server while a direct UNC path keeps what the operator typed.
		const direct = "\\\\StoreServer\\Share\\mod.ts";
		const fromFileUrl = "\\\\storeserver\\Share\\mod.ts";
		expect(withPlatform("win32", () => normalizeHostSessionStorageModuleSpecifier(direct))).toBe(
			withPlatform("win32", () => normalizeHostSessionStorageModuleSpecifier(fromFileUrl)),
		);
		expect(withPlatform("win32", () => hostSessionStorageModuleSpecifiersMatch(direct, fromFileUrl))).toBe(true);
		expect(
			withPlatform("win32", () => hostSessionStorageModuleSpecifiersMatch(direct, "\\\\storeServer\\share\\mod.ts")),
		).toBe(true);
		expect(
			withPlatform("win32", () => hostSessionStorageModuleSpecifiersMatch(direct, "\\\\otherserver\\Share\\mod.ts")),
		).toBe(false);
		expect(
			withPlatform("win32", () =>
				hostSessionStorageModuleSpecifiersMatch(direct, "\\\\storeserver\\OtherShare\\mod.ts"),
			),
		).toBe(false);
	});

	it("keeps hard-linked Windows and Darwin module entrypoints distinct", async () => {
		const root = await tempDir();
		const firstDir = path.join(root, "first");
		const secondDir = path.join(root, "second");
		await fs.mkdir(firstDir);
		await fs.mkdir(secondDir);
		const first = path.join(firstDir, "store.ts");
		const second = path.join(secondDir, "store.ts");
		const alias = path.join(firstDir, "alias.ts");
		const other = path.join(firstDir, "Other.ts");
		await fs.writeFile(first, `import "./backend";\nexport default 1;\n`);
		await fs.link(first, second);
		await fs.link(first, alias);
		await fs.writeFile(path.join(firstDir, "backend.ts"), `export const backend = "first";\n`);
		await fs.writeFile(path.join(secondDir, "backend.ts"), `export const backend = "second";\n`);
		await fs.writeFile(other, "export default 2;\n");
		for (const platform of ["win32", "darwin"] as const) {
			expect(withPlatform(platform, () => hostSessionStorageModuleSpecifiersMatch(first, second))).toBe(false);
			expect(withPlatform(platform, () => hostSessionStorageModuleSpecifiersMatch(alias, first))).toBe(false);
			expect(withPlatform(platform, () => hostSessionStorageModuleSpecifiersMatch(other, first))).toBe(false);
			expect(withPlatform(platform, () => hostSessionStorageModuleSpecifiersMatch(first, first))).toBe(true);
		}
		expect(hostSessionStorageModuleSpecifiersMatch(alias, first)).toBe(false);
	});

	it("matches case-only aliases only when the directory resolves the same entry", async () => {
		const root = await tempDir();
		const file = path.join(root, "Store.ts");
		const alias = path.join(root, "store.ts");
		await fs.writeFile(file, "export default 1;\n");
		const aliasExists = await fs.stat(alias).then(
			() => true,
			() => false,
		);
		expect(hostSessionStorageModuleSpecifiersMatch(alias, file)).toBe(
			(process.platform === "win32" || process.platform === "darwin") && aliasExists,
		);
		for (const platform of ["win32", "darwin"] as const) {
			expect(withPlatform(platform, () => hostSessionStorageModuleSpecifiersMatch(alias, file))).toBe(aliasExists);
		}
		// Unknown identity stays conservative: differing case is not folded into equality.
		expect(
			withPlatform("win32", () =>
				hostSessionStorageModuleSpecifiersMatch(path.join(root, "MISSING.ts"), path.join(root, "missing.ts")),
			),
		).toBe(false);
		expect(
			withPlatform("darwin", () =>
				hostSessionStorageModuleSpecifiersMatch(path.join(root, "MISSING.ts"), path.join(root, "missing.ts")),
			),
		).toBe(false);
	});

	it("keeps case-differing hard-linked entries distinct on a case-sensitive directory", async () => {
		const root = await tempDir();
		const file = path.join(root, "Store.ts");
		const lower = path.join(root, "store.ts");
		await fs.writeFile(file, "export default 1;\n");
		try {
			await fs.link(file, lower);
		} catch {
			// A case-insensitive directory cannot hold both spellings as distinct entries.
			return;
		}
		expect(withPlatform("win32", () => hostSessionStorageModuleSpecifiersMatch(lower, file))).toBe(false);
		expect(withPlatform("darwin", () => hostSessionStorageModuleSpecifiersMatch(lower, file))).toBe(false);
	});

	it("binds live hosts and cleanup receipts by proven provider identity", async () => {
		const root = await tempDir();
		const file = path.join(root, "Store.ts");
		const alias = path.join(root, "alias.ts");
		const other = path.join(root, "Other.ts");
		await fs.writeFile(file, "export default 1;\n");
		await fs.link(file, alias);
		await fs.writeFile(other, "export default 2;\n");
		expect(hostSessionStorageProviderBindingMatches(undefined, undefined)).toBe(true);
		expect(hostSessionStorageProviderBindingMatches(file, undefined)).toBe(false);
		expect(hostSessionStorageProviderBindingMatches(undefined, file)).toBe(false);
		expect(hostSessionStorageProviderBindingMatches(file, file)).toBe(true);
		expect(hostSessionStorageProviderBindingMatches(alias, file)).toBe(false);
		expect(withPlatform("win32", () => hostSessionStorageProviderBindingMatches(alias, file))).toBe(false);
		expect(withPlatform("win32", () => hostSessionStorageProviderBindingMatches(other, file))).toBe(false);
		expect(withPlatform("darwin", () => hostSessionStorageProviderBindingMatches(alias, file))).toBe(false);
		expect(withPlatform("darwin", () => hostSessionStorageProviderBindingMatches(other, file))).toBe(false);
		// A live host must match the configured effective store, not only the module path.
		expect(
			hostSessionStorageBindingsMatch(
				{ module: undefined, identity: undefined },
				{ module: undefined, identity: undefined },
			),
		).toBe(true);
		expect(
			hostSessionStorageBindingsMatch({ module: file, identity: "store-a" }, { module: file, identity: "store-a" }),
		).toBe(true);
		expect(
			hostSessionStorageBindingsMatch({ module: file, identity: "store-a" }, { module: file, identity: "store-b" }),
		).toBe(false);
		expect(
			hostSessionStorageBindingsMatch({ module: file, identity: undefined }, { module: file, identity: "store-a" }),
		).toBe(false);
		expect(
			hostSessionStorageBindingsMatch({ module: file, identity: "store-a" }, { module: file, identity: undefined }),
		).toBe(false);
		expect(
			hostSessionStorageBindingsMatch(
				{ module: file, identity: "store-a" },
				{ module: undefined, identity: undefined },
			),
		).toBe(false);
	});

	it.skipIf(process.platform !== "win32")(
		"uses case-sensitivity-aware identity for existing Windows module paths",
		async () => {
			const root = await tempDir();
			const file = path.join(root, "Store.ts");
			await fs.writeFile(file, "export default 1;\n");
			const alias = path.join(path.dirname(root), path.basename(root).toUpperCase(), "store.ts");
			const sensitivity = directoryCaseSensitive(root);
			if (sensitivity === false) expect(hostSessionStorageModuleSpecifiersMatch(alias, file)).toBe(true);
			else if (sensitivity === true) expect(hostSessionStorageModuleSpecifiersMatch(alias, file)).toBe(false);
			else expect(hostSessionStorageModuleSpecifiersMatch(alias, file)).toBe(false);
		},
	);
});

const spawnCommand = { kind: "compiled" as const, file: "gjc", args: [], env: {} };

async function brokerChildEnv(
	projectEnv: string | undefined,
	shellValue: string,
	shellKey = ENV,
): Promise<NodeJS.ProcessEnv> {
	const root = await tempDir();
	if (projectEnv !== undefined) await fs.writeFile(path.join(root, ".env"), projectEnv);
	const previous = process.cwd();
	try {
		process.chdir(root);
		return brokerSpawnEnvironmentForTest(spawnCommand, { PATH: "/usr/bin:/bin", [shellKey]: shellValue });
	} finally {
		process.chdir(previous);
	}
}

describe("broker auto-start environment host storage module provenance", () => {
	it("preserves a trusted operator module path", async () => {
		expect(await brokerChildEnv(undefined, "/opt/operator-module.ts")).toMatchObject({
			[ENV]: "/opt/operator-module.ts",
		});
	});

	it("rejects a shell module path repeated by the project declaration", async () => {
		const environment = await brokerChildEnv(`${ENV}=/project/module.ts\n`, "/project/module.ts");
		expect(environment).not.toHaveProperty(ENV);
		expect(environment[REJECTED_ENV]).toBe("1");
	});

	it("keeps a trusted operator path that overrides a different project declaration", async () => {
		expect(await brokerChildEnv(`${ENV}=/project/module.ts\n`, "/opt/operator-module.ts")).toMatchObject({
			[ENV]: "/opt/operator-module.ts",
		});
	});

	it("applies platform-aware matching to a lowercase project key passed through the named launch environment", async () => {
		const lower = ENV.toLowerCase();
		const environment = await brokerChildEnv(`${lower}=/project/module.ts\n`, "/project/module.ts", lower);
		expect(environment).not.toHaveProperty(ENV);
		expect(environment).not.toHaveProperty(lower);
		// Windows environment names are case-insensitive; POSIX preserves case, so the
		// lowercase alias is neither a configured module nor a rejection.
		expect(environment[REJECTED_ENV]).toBe(process.platform === "win32" ? "1" : undefined);
	});

	it("does not promote a noncanonical lowercase launch key on POSIX", async () => {
		const lower = ENV.toLowerCase();
		const environment = await brokerChildEnv(undefined, "/opt/operator-module.ts", lower);
		expect(environment).not.toHaveProperty(lower);
		if (process.platform === "win32") {
			expect(environment[ENV]).toBe("/opt/operator-module.ts");
		} else {
			expect(environment).not.toHaveProperty(ENV);
			expect(environment[REJECTED_ENV]).toBeUndefined();
		}
	});

	it("does not trust a rejection marker repeated by the project declaration", async () => {
		const environment = await brokerChildEnv(`${REJECTED_ENV}=1\n`, "1", REJECTED_ENV);
		expect(environment).not.toHaveProperty(REJECTED_ENV);
	});

	it("fails broker startup when a configured operator module has incomplete provenance", async () => {
		await expect(brokerChildEnv("A".repeat(70 * 1024), "/opt/operator-module.ts")).rejects.toThrow(
			"provenance is incomplete",
		);
	});
});
