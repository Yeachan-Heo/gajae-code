import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "../src/async";
import {
	lexicalPathContainmentRelative,
	lexicalPathLocationsEqual,
	type PathContainmentOptions,
	PathContainmentTestHooks,
	pathContainmentRelative,
	pathContainsPath,
	pathLocationsEqual,
} from "../src/utils/path-containment";

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

function testWindowsOrdinalCaseFold(value: string): string {
	let folded = "";
	for (const character of value) {
		if (character === "İ" || character === "ß") {
			folded += character;
			continue;
		}
		if (character === "σ" || character === "ς") {
			folded += "Σ";
			continue;
		}
		const upper = character.toUpperCase();
		folded += upper.length === character.length ? upper : character;
	}
	return folded;
}

function windowsSeam(overrides: Partial<PathContainmentOptions> = {}): PathContainmentOptions {
	return {
		platform: "win32",
		pathApi: path.win32,
		canonicalize: (target, api) => api.resolve(target),
		samePhysicalObject: () => undefined,
		caseFold: testWindowsOrdinalCaseFold,
		...overrides,
	};
}

describe("path containment", () => {
	// Windows cannot run on this host; inject path.win32 semantics instead.
	test("Windows case-sensitive sibling directories are not contained", () => {
		const seam = windowsSeam({
			samePhysicalObject: () => false,
			directoryCaseSensitive: () => true,
		});
		expect(pathContainsPath("C:\\work\\Store", "C:\\work\\store", seam)).toBe(false);
		expect(pathContainsPath("C:\\work\\store", "C:\\work\\Store", seam)).toBe(false);
		expect(pathContainmentRelative("C:\\work\\Store", "C:\\work\\store\\child", seam)).toBeNull();
		expect(pathLocationsEqual("C:\\work\\Store", "C:\\work\\store", seam)).toBe(false);
		expect(pathContainsPath("C:\\work\\Store", "C:\\work\\Store\\child", seam)).toBe(true);
		expect(pathContainmentRelative("C:\\work\\Store", "C:\\work\\Store\\child", seam)).toBe("child");
	});

	test("Windows case-insensitive volume treats a differently cased alias as contained", () => {
		const aliasCanonical = new Map<string, string>([
			["C:\\work\\Store", "C:\\work\\Store"],
			["C:\\work\\STORE", "C:\\work\\Store"],
			["C:\\work\\store", "C:\\work\\Store"],
			["C:\\work\\STORE\\child", "C:\\work\\Store\\child"],
			["C:\\work\\store\\child", "C:\\work\\Store\\child"],
		]);
		const seam = windowsSeam({
			canonicalize: (target, api) => {
				const resolved = api.resolve(target);
				return aliasCanonical.get(resolved) ?? resolved;
			},
			directoryCaseSensitive: () => false,
			samePhysicalObject: () => undefined,
		});
		expect(pathContainsPath("C:\\work\\Store", "C:\\work\\STORE", seam)).toBe(true);
		expect(pathContainmentRelative("C:\\work\\Store", "C:\\work\\STORE", seam)).toBe("");
		expect(pathLocationsEqual("C:\\work\\Store", "C:\\work\\store", seam)).toBe(true);
		expect(pathContainmentRelative("C:\\work\\Store", "C:\\work\\STORE\\child", seam)).toBe("child");
	});

	test("Windows case-insensitive directory folds an unresolved child spelling", () => {
		const seam = windowsSeam({
			directoryCaseSensitive: () => false,
		});
		expect(pathContainsPath("C:\\work\\Store", "C:\\work\\STORE\\new-child", seam)).toBe(true);
		expect(pathContainmentRelative("C:\\work\\Store", "C:\\work\\STORE\\new-child", seam)).toBe("new-child");
	});

	test("Windows unknown case semantics keeps a contained store contained", () => {
		const seam = windowsSeam({
			directoryCaseSensitive: () => undefined,
		});
		expect(pathContainsPath("C:\\work\\Store", "C:\\work\\STORE\\child", seam)).toBe(true);
	});

	test("lexical location equality accepts a case alias but rejects sensitive siblings and symlinks", () => {
		const insensitiveSeam = windowsSeam({
			platform: "win32",
			pathApi: path.win32,
			directoryCaseSensitive: () => false,
		});
		expect(lexicalPathLocationsEqual("C:\\work\\Store\\SUB", "C:\\work\\Store\\sub", insensitiveSeam)).toBe(true);
		const sensitiveSeam = windowsSeam({
			platform: "win32",
			pathApi: path.win32,
			directoryCaseSensitive: () => true,
		});
		expect(lexicalPathLocationsEqual("C:\\work\\Store\\SUB", "C:\\work\\Store\\sub", sensitiveSeam)).toBe(false);

		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-path-alias-"));
		temporaryDirectories.push(root);
		const real = path.join(root, "sub");
		const link = path.join(root, "SUB");
		fs.mkdirSync(real);
		fs.symlinkSync(real, link);
		const posixWindowsSeam = windowsSeam({
			platform: "win32",
			pathApi: path.posix,
			directoryCaseSensitive: () => false,
		});
		expect(lexicalPathLocationsEqual(link, real, posixWindowsSeam)).toBe(false);
	});

	test("lexical containment stays case-exact on Windows volume roots", () => {
		const seam = windowsSeam();
		expect(lexicalPathContainmentRelative("c:\\work\\Store", "C:\\work\\Store\\child", seam)).toBe("child");
		expect(lexicalPathContainmentRelative("C:\\work\\Store", "C:\\work\\store\\child", seam)).toBeNull();
	});

	test("Windows ordinal fold distinguishes Unicode expansions and admits final sigma aliases", () => {
		const seam = windowsSeam({
			directoryCaseSensitive: () => false,
			samePhysicalObject: () => undefined,
		});
		expect(pathContainsPath("C:\\work\\İ", "C:\\work\\i\u0307\\child", seam)).toBe(false);
		expect(pathLocationsEqual("C:\\work\\İ", "C:\\work\\i\u0307", seam)).toBe(false);
		expect(pathContainsPath("C:\\work\\σ", "C:\\work\\ς\\child", seam)).toBe(true);
		expect(lexicalPathLocationsEqual("C:\\work\\σ", "C:\\work\\ς", seam)).toBe(true);
	});

	test("Windows ordinal fold keeps UNC root aliases separate from Unicode expansions", () => {
		const seam = windowsSeam({ directoryCaseSensitive: () => false });
		expect(pathContainsPath("\\\\server\\Share\\dir", "\\\\server\\SHARE\\dir\\child", seam)).toBe(true);
		expect(pathContainsPath("\\\\server\\İ\\dir", "\\\\server\\i\u0307\\dir\\child", seam)).toBe(false);
	});

	test("Task move scopes use injected Windows case semantics for sibling and alias stores", async () => {
		const previous = PathContainmentTestHooks.options;
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		try {
			// Case-sensitive Windows directory: a case-only sibling is an independent store.
			// Use POSIX path shapes because AsyncJobManager resolves paths with the host path module.
			PathContainmentTestHooks.options = windowsSeam({
				platform: "win32",
				pathApi: path.posix,
				canonicalize: (target, api) => api.resolve(target),
				samePhysicalObject: () => false,
				directoryCaseSensitive: () => true,
			});
			const sensitiveMove = manager.prepareTaskPathMove("/work/Store", {
				additionalTaskPathStores: ["/work/store"],
			});
			try {
				expect(() =>
					manager.register("task", "case-sensitive-sibling", async () => "unused", {
						taskPathStore: "/work/store",
					}),
				).toThrow("Session Task output paths are moving.");
				expect(() =>
					manager.register("task", "case-sensitive-nested", async () => "unused", {
						taskPathStore: "/work/Store/nested",
					}),
				).toThrow("Session Task output paths are moving.");
			} finally {
				sensitiveMove[Symbol.dispose]();
			}

			// Case-insensitive volume: differently cased spellings collapse to one store and stay fenced.
			PathContainmentTestHooks.options = windowsSeam({
				platform: "win32",
				pathApi: path.posix,
				canonicalize: (target, api) => {
					const resolved = api.resolve(target);
					return resolved === "/work/store" ? "/work/Store" : resolved;
				},
				samePhysicalObject: () => undefined,
				directoryCaseSensitive: () => false,
			});
			const aliasedMove = manager.prepareTaskPathMove("/work/Store", {
				additionalTaskPathStores: ["/work/store"],
			});
			try {
				expect(() =>
					manager.register("task", "case-insensitive-alias", async () => "unused", {
						taskPathStore: "/work/store",
					}),
				).toThrow("Session Task output paths are moving.");
			} finally {
				aliasedMove[Symbol.dispose]();
			}
		} finally {
			PathContainmentTestHooks.options = previous;
			await manager.dispose();
		}
	});

	test("POSIX filesystem containment resolves symlink aliases and keeps siblings distinct", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-path-containment-"));
		temporaryDirectories.push(root);
		const upper = path.join(root, "Store");
		const lower = path.join(root, "store");
		const child = path.join(upper, "child");
		const alias = path.join(root, "alias");
		fs.mkdirSync(child, { recursive: true });
		fs.mkdirSync(lower);
		fs.symlinkSync(upper, alias);
		expect(pathContainsPath(upper, child)).toBe(true);
		expect(pathContainmentRelative(upper, child)).toBe("child");
		expect(pathContainsPath(upper, lower)).toBe(false);
		expect(pathContainsPath(alias, child)).toBe(true);
		expect(pathLocationsEqual(upper, alias)).toBe(true);
	});
});
