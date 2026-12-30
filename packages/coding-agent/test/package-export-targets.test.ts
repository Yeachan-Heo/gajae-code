import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const packageDir = path.resolve(import.meta.dir, "..");
const packageJsonPath = path.join(packageDir, "package.json");

type ExportTarget = string | null | { [condition: string]: ExportTarget };
type ExportMap = Record<string, ExportTarget>;

async function readExportMap(): Promise<ExportMap> {
	const manifest = (await Bun.file(packageJsonPath).json()) as { exports?: ExportMap };
	return manifest.exports ?? {};
}

function collectTargets(target: ExportTarget): string[] {
	if (target === null) return [];
	if (typeof target === "string") return [target];
	return Object.values(target).flatMap(collectTargets);
}

function isPattern(key: string): boolean {
	return key.includes("*");
}

describe("coding-agent package export targets", () => {
	it("resolves every declared non-pattern subpath to an existing file", async () => {
		const exportsMap = await readExportMap();
		const missing: string[] = [];
		for (const [key, target] of Object.entries(exportsMap)) {
			if (target === null || isPattern(key)) continue;
			for (const file of collectTargets(target)) {
				if (file.includes("*")) continue;
				if (!fs.existsSync(path.join(packageDir, file))) missing.push(`${key} -> ${file}`);
			}
		}
		expect(missing).toEqual([]);
	});

	it("explicitly blocks removed component subpaths", async () => {
		const exportsMap = await readExportMap();
		// These modules were deleted in favour of retained flows. The generic
		// "./modes/components/*" pattern still covers every other component, so
		// removed subpaths must stay explicitly blocked instead of resolving to a
		// wildcard target that no longer exists.
		const removed = [
			"./modes/components/model-role-editor",
			"./modes/components/role-model-picker",
			"./modes/components/sessions-dashboard",
		];
		for (const subpath of removed) {
			expect(exportsMap[subpath]).toBeNull();
			const relativeTarget = subpath.replace("./", "src/");
			expect(fs.existsSync(path.join(packageDir, relativeTarget))).toBe(false);
			expect(fs.existsSync(`${path.join(packageDir, relativeTarget)}.ts`)).toBe(false);
		}
	});
});
