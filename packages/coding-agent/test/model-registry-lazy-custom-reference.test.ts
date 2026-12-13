import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "../src/session/auth-storage";

const repoRoot = path.resolve(import.meta.dir, "../../..");

describe("ModelRegistry lazy customReferenceMap initialization", () => {
	test("importing model-registry.ts does not eagerly read or hydrate bundled models.json", () => {
		const script = [
			'const fs = require("node:fs");',
			"const origReadFileSync = fs.readFileSync;",
			"let modelsJsonReads = 0;",
			"fs.readFileSync = (...args) => {",
			'  if (typeof args[0] === "string" && args[0].endsWith("models.json")) modelsJsonReads++;',
			"  return origReadFileSync(...args);",
			"};",
			'await import("./packages/coding-agent/src/config/model-registry.ts");',
			"console.log(JSON.stringify({ modelsJsonReads }));",
		].join("\n");

		const proc = Bun.spawnSync(["bun", "-e", script], {
			cwd: repoRoot,
			env: { ...process.env, HOME: os.tmpdir(), TMPDIR: os.tmpdir() },
			stdout: "pipe",
			stderr: "pipe",
		});

		expect(proc.exitCode).toBe(0);
		const parsed = JSON.parse(proc.stdout.toString().trim()) as { modelsJsonReads: number };
		expect(parsed.modelsJsonReads).toBe(0);
	});

	test("resolves custom model references lazily on first ModelRegistry lookup", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mr-lazy-ref-"));
		try {
			const modelsPath = path.join(dir, "models.yml");
			fs.writeFileSync(
				modelsPath,
				[
					"providers:",
					"  custom-proxy:",
					"    baseUrl: https://example.invalid/v1",
					"    api: openai-completions",
					"    apiKey: sk-test-dummy",
					"    models:",
					"      - id: claude-sonnet-4-20250514",
					"      - id: minimax-m2",
					"",
				].join("\n"),
			);
			const { ModelRegistry } = await import("../src/config/model-registry");
			const auth = await AuthStorage.create(path.join(dir, "auth.db"));
			const registry = new ModelRegistry(auth, modelsPath);
			const models = registry.getAll().filter(model => model.provider === "custom-proxy");
			const sonnet = models.find(model => model.id === "claude-sonnet-4-20250514");
			const minimax = models.find(model => model.id === "minimax-m2");

			expect(sonnet).toBeDefined();
			expect(sonnet?.contextWindow).toBeGreaterThan(128_000);
			expect(sonnet?.cost.input).toBeGreaterThan(0);
			expect(minimax).toBeDefined();
			expect(minimax?.reasoning).toBe(true);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
