import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Settings } from "../../src/config/settings";
import { loadExtensions } from "../../src/extensibility/extensions/loader";
import { createLegacyPiModuleLifecycle, loadLegacyPiModule } from "../../src/extensibility/plugins/legacy-pi-compat";
import { createAgentSession } from "../../src/sdk/session";
import { SessionManager } from "../../src/session/session-manager";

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
	process.env.TMPDIR = dir;
	process.env.TEMP = dir;
	process.env.TMP = dir;
}

async function mirrorRootNames(tempRoot: string): Promise<string[]> {
	return (await fs.readdir(tempRoot)).filter(name => name.startsWith("gjc-legacy-pi-mirror-"));
}

async function writeLoadableExtension(markerPath?: string): Promise<{ entry: string; sourceDir: string }> {
	const sourceDir = await tempDir("gjc-legacy-pi-lifecycle-source-");
	await fs.writeFile(path.join(sourceDir, "helper.ts"), 'export const helper = "helper";\n');
	const marker = markerPath ? `\tfs.writeFileSync(${JSON.stringify(markerPath)}, "loaded");\n` : "";
	const entry = path.join(sourceDir, "index.ts");
	await fs.writeFile(
		entry,
		[
			'import * as fs from "node:fs";',
			'import { helper } from "./helper";',
			"export default function extension() {",
			marker,
			"\tvoid helper;\n\tvoid fs;",
			"}",
			"export const mirroredAt = import.meta.path;",
			"export const value = helper;",
		].join("\n"),
	);
	return { entry, sourceDir };
}

function sessionOptions(entry: string, sourceDir: string) {
	return {
		cwd: sourceDir,
		agentDir: sourceDir,
		settings: Settings.isolated({}),
		sessionManager: SessionManager.inMemory(),
		disableExtensionDiscovery: true,
		additionalExtensionPaths: [entry],
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
	};
}

describe("legacy-pi mirror lifecycle", () => {
	it("releases the mirror root and source snapshot when its lifecycle ends", async () => {
		const { entry } = await writeLoadableExtension();
		const tempRoot = await tempDir("gjc-legacy-pi-lifecycle-tmp-");
		useTempRoot(tempRoot);
		const lifecycle = createLegacyPiModuleLifecycle();

		const loaded = (await loadLegacyPiModule(entry, {
			lifecycle,
		})) as { value: string; mirroredAt: string };

		expect(loaded.value).toBe("helper");
		expect(path.dirname(loaded.mirroredAt)).toBe(path.join(tempRoot, (await mirrorRootNames(tempRoot))[0]!));
		expect(await mirrorRootNames(tempRoot)).toHaveLength(1);

		await lifecycle.release();

		expect(await mirrorRootNames(tempRoot)).toEqual([]);
		await expect(fs.access(loaded.mirroredAt)).rejects.toThrow();
		// Release is idempotent.
		await lifecycle.release();

		// A replacement at the released root path is not served by the shared dispatcher.
		await fs.mkdir(path.dirname(loaded.mirroredAt), { recursive: true, mode: 0o700 });
		const hijackedPath = path.join(path.dirname(loaded.mirroredAt), "hijack.ts");
		await fs.writeFile(hijackedPath, "export const hijacked = true;\n");
		await expect(import(pathToFileURL(hijackedPath).href)).rejects.toThrow(
			"Legacy extension mirror module is not from the verified mirror",
		);
	});

	it("releases each root across repeated loads without retaining the previous one", async () => {
		const { entry } = await writeLoadableExtension();
		const tempRoot = await tempDir("gjc-legacy-pi-repeat-tmp-");
		useTempRoot(tempRoot);

		for (let index = 0; index < 3; index++) {
			const lifecycle = createLegacyPiModuleLifecycle();
			const loaded = (await loadLegacyPiModule(entry, { lifecycle })) as { value: string };
			expect(loaded.value).toBe("helper");
			expect(await mirrorRootNames(tempRoot)).toHaveLength(1);

			await lifecycle.release();
			expect(await mirrorRootNames(tempRoot)).toEqual([]);
		}
	});

	it("releases mirror resources from loadExtensions when its result is released", async () => {
		const { entry, sourceDir } = await writeLoadableExtension();
		const tempRoot = await tempDir("gjc-legacy-pi-loader-tmp-");
		useTempRoot(tempRoot);

		const result = await loadExtensions([entry], sourceDir);

		expect(result.errors).toEqual([]);
		expect(result.extensions).toHaveLength(1);
		expect(await mirrorRootNames(tempRoot)).toHaveLength(1);

		await result.release?.();

		expect(await mirrorRootNames(tempRoot)).toEqual([]);
	});

	it("releases the mirror immediately when an extension fails to provide a factory", async () => {
		const sourceDir = await tempDir("gjc-legacy-pi-invalid-source-");
		const entry = path.join(sourceDir, "index.ts");
		await fs.writeFile(entry, "export const notAFactory = true;\n");
		const tempRoot = await tempDir("gjc-legacy-pi-invalid-tmp-");
		useTempRoot(tempRoot);

		const result = await loadExtensions([entry], sourceDir);

		expect(result.extensions).toEqual([]);
		expect(result.errors[0]?.error).toContain("does not export a valid factory function");
		expect(await mirrorRootNames(tempRoot)).toEqual([]);
	});

	it("releases mirror resources when an SDK session is disposed", async () => {
		const markerDir = await tempDir("gjc-legacy-pi-session-marker-");
		const markerPath = path.join(markerDir, "factory-ran");
		const { entry, sourceDir } = await writeLoadableExtension(markerPath);
		const tempRoot = await tempDir("gjc-legacy-pi-session-tmp-");
		useTempRoot(tempRoot);

		const { session } = await createAgentSession(sessionOptions(entry, sourceDir));
		try {
			expect(await fs.readFile(markerPath, "utf8")).toBe("loaded");
			expect(await mirrorRootNames(tempRoot)).toHaveLength(1);
		} finally {
			await session.dispose();
		}

		expect(await mirrorRootNames(tempRoot)).toEqual([]);
	});

	it("releases mirror resources when SDK session startup fails after extension loading", async () => {
		const markerDir = await tempDir("gjc-legacy-pi-startup-marker-");
		const markerPath = path.join(markerDir, "factory-ran");
		const { entry, sourceDir } = await writeLoadableExtension(markerPath);
		const tempRoot = await tempDir("gjc-legacy-pi-startup-tmp-");
		useTempRoot(tempRoot);

		await expect(
			createAgentSession({
				...sessionOptions(entry, sourceDir),
				credentialSelector: {
					selector: { kind: "id", value: "1" },
					raw: "id:1",
				},
			}),
		).rejects.toThrow("requires a resolved model");

		expect(await fs.readFile(markerPath, "utf8")).toBe("loaded");
		expect(await mirrorRootNames(tempRoot)).toEqual([]);
	});
});
