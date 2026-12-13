import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

describe("bundled catalog generated model policies", () => {
	test("applies generated model policies to stale Fable/Mythos rows lacking compat.toolChoiceSupport", () => {
		const modelsUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/models.ts")).href;
		const script = `
import { createRequire } from "node:module";
const require = createRequire(${JSON.stringify(modelsUrl)});
const fs = require("node:fs");
const realReadFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
	const raw = realReadFileSync.call(this, file, ...args);
	if (!String(file).endsWith("models.json")) return raw;
	const catalog = JSON.parse(String(raw));
	const anthropicFable = catalog.anthropic["claude-fable-5-2"];
	delete anthropicFable.compat;
	anthropicFable.name = "Claude Fable 5.2";
	anthropicFable.cost = { input: -5, output: 999, cacheRead: 999, cacheWrite: 999 };
	anthropicFable.thinking = { mode: "budget", minLevel: "low", maxLevel: "high" };

	const bedrockFable = catalog["amazon-bedrock"]["us.anthropic.claude-fable-5-2"];
	delete bedrockFable.compat;
	bedrockFable.name = "Claude Fable 5.2 (US)";
	bedrockFable.cost = { input: -1, output: -2, cacheRead: -3, cacheWrite: -4 };
	bedrockFable.thinking = { mode: "budget", minLevel: "low", maxLevel: "high" };
	return JSON.stringify(catalog);
};
const { getBundledModel } = await import(${JSON.stringify(modelsUrl)});
const anthropic = getBundledModel("anthropic", "claude-fable-5-2");
const bedrock = getBundledModel("amazon-bedrock", "us.anthropic.claude-fable-5-2");
console.log(JSON.stringify({ anthropic, bedrock }));
`;
		const proc = Bun.spawnSync({
			cmd: [process.execPath, "-e", script],
			cwd: path.resolve(import.meta.dir, "../../.."),
			env: { HOME: Bun.env.HOME ?? "", PATH: Bun.env.PATH ?? "" },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(proc.exitCode).toBe(0);
		const result = JSON.parse(new TextDecoder().decode(proc.stdout).trim()) as {
			anthropic: {
				name: string;
				compat?: { toolChoiceSupport?: string };
				cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
				thinking?: { mode: string; minLevel: string; maxLevel: string; levels?: string[] };
			};
			bedrock: {
				name: string;
				compat?: { toolChoiceSupport?: string };
				cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
				thinking?: { mode: string; minLevel: string; maxLevel: string; levels?: string[] };
			};
		};

		// Anthropic Messages Fable 5.2 receives toolChoiceSupport: "auto" AND full generated policies.
		expect(result.anthropic.compat?.toolChoiceSupport).toBe("auto");
		expect(result.anthropic.name).toBe("Anthropic Fable 5.2");
		expect(result.anthropic.cost.input).toBe(0);
		expect(result.anthropic.thinking).toEqual({
			mode: "anthropic-adaptive",
			minLevel: "minimal",
			maxLevel: "max",
		});

		// Bedrock Converse Fable 5.2 receives toolChoiceSupport: "auto" AND non-negative cost + adaptive thinking.
		expect(result.bedrock.compat?.toolChoiceSupport).toBe("auto");
		expect(result.bedrock.name).toBe("Anthropic Fable 5.2 (US)");
		expect(result.bedrock.cost.input).toBeGreaterThanOrEqual(0);
		expect(result.bedrock.cost.output).toBeGreaterThanOrEqual(0);
		expect(result.bedrock.cost.cacheRead).toBeGreaterThanOrEqual(0);
		expect(result.bedrock.cost.cacheWrite).toBeGreaterThanOrEqual(0);
		expect(result.bedrock.thinking).toEqual({
			mode: "anthropic-adaptive",
			minLevel: "minimal",
			maxLevel: "max",
			levels: ["minimal", "low", "medium", "high", "max"],
		});
	});
});
