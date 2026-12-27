import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");

interface PackageJson {
	bin?: Record<string, string> | string;
}

function readPackageJson(pkgRel: string): PackageJson {
	const file = path.join(repoRoot, pkgRel, "package.json");
	return JSON.parse(fs.readFileSync(file, "utf8")) as PackageJson;
}

function readBin(rel: string): string {
	return fs.readFileSync(path.join(repoRoot, rel), "utf8");
}

describe("가재씨 launcher alias", () => {
	const packages = [
		{ name: "gajae-code", rel: "packages/gajae-code" },
		{ name: "@gajae-code/coding-agent", rel: "packages/coding-agent" },
	];

	for (const { name, rel } of packages) {
		describe(`${name} bin`, () => {
			it("declares 가재씨 as a bin key alongside gjc", () => {
				const pkg = readPackageJson(rel);
				expect(typeof pkg.bin).toBe("object");
				expect(pkg.bin).not.toBeNull();
				const bin = pkg.bin as Record<string, string>;
				expect(bin.gjc).toBeDefined();
				expect(bin.가재씨).toBeDefined();
			});

			it("maps 가재씨 to the gajaessi.js POSIX wrapper", () => {
				const pkg = readPackageJson(rel);
				const bin = pkg.bin as Record<string, string>;
				expect(bin.가재씨).toBe("bin/gajaessi.js");
				expect(fs.existsSync(path.join(repoRoot, rel, "bin", "gajaessi.js"))).toBe(true);
			});

			it("keeps Unix bin targets as executable shebang scripts", () => {
				const pkg = readPackageJson(rel);
				const bin = pkg.bin as Record<string, string>;
				for (const [name, expected] of [
					["gjc", "bin/gjc.js"],
					["가재씨", "bin/gajaessi.js"],
				] as const) {
					expect(bin[name]).toBe(expected);
					const file = path.join(repoRoot, rel, expected);
					expect(readBin(path.join(rel, expected))).toStartWith(
						"#!/usr/bin/env -S -u BUN_OPTIONS -u BUN_INSPECT_PRELOAD bun --config=/dev/null --no-env-file\n",
					);
					expect(fs.statSync(file).mode & 0o111).not.toBe(0);
				}
			});

			it("ships a gajaessi.js wrapper byte-identical to the canonical gjc.js", () => {
				const gjcContent = readBin(path.join(rel, "bin/gjc.js"));
				const aliasContent = readBin(path.join(rel, "bin/gajaessi.js"));
				expect(aliasContent).toBe(gjcContent);
			});

			it("ships a gajaessi.cmd launcher byte-identical to the canonical gjc.cmd", () => {
				const gjcContent = readBin(path.join(rel, "bin/gjc.cmd"));
				const aliasContent = readBin(path.join(rel, "bin/gajaessi.cmd"));
				expect(aliasContent).toBe(gjcContent);
			});
		});
	}

	it("resolves Bun from PATH instead of invoking a bare name in the Windows launcher", () => {
		for (const rel of [
			"packages/gajae-code/bin/gjc.cmd",
			"packages/gajae-code/bin/gajaessi.cmd",
			"packages/coding-agent/bin/gjc.cmd",
			"packages/coding-agent/bin/gajaessi.cmd",
		]) {
			const launcher = readBin(rel);
			const separator = launcher.indexOf("\r\n");
			expect(separator).toBeGreaterThan(0);
			const posix = launcher.slice(0, separator);
			const windows = launcher.slice(separator + 2);
			expect(posix).toContain("unset BUN_OPTIONS BUN_INSPECT_PRELOAD; exec bun");
			expect(windows).toContain('set "BUN_OPTIONS="');
			expect(windows).toContain('set "BUN_INSPECT_PRELOAD="');
			expect(windows).toContain('for %%B in (bun.exe) do set "GJC_BUN=%%~$PATH:B"');
			expect(windows).toContain('"%GJC_BUN%" --config="%~dp0empty-bunfig.toml" --no-env-file "%~dp0gjc.js" %*');
			expect(windows).not.toMatch(/(?:^|\r?\n)\s*bun(?:\.exe)?\s/);
		}
	});

	it("both packages share one canonical wrapper text", () => {
		const texts = [
			readBin("packages/gajae-code/bin/gjc.js"),
			readBin("packages/gajae-code/bin/gajaessi.js"),
			readBin("packages/coding-agent/bin/gjc.js"),
			readBin("packages/coding-agent/bin/gajaessi.js"),
		];
		expect(new Set(texts).size).toBe(1);
		const launchers = [
			readBin("packages/gajae-code/bin/gjc.cmd"),
			readBin("packages/gajae-code/bin/gajaessi.cmd"),
			readBin("packages/coding-agent/bin/gjc.cmd"),
			readBin("packages/coding-agent/bin/gajaessi.cmd"),
		];
		expect(new Set(launchers).size).toBe(1);
	});
});
