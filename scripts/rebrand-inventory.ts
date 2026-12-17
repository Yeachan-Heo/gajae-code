#!/usr/bin/env bun
import * as fs from "node:fs";
import * as path from "node:path";

type PackageInventory = {
	bins: string[];
	name: string;
	path: string;
	version?: string;
};

type VisibleDefinition = {
	name: string;
	path: string;
	type: "agent" | "command" | "rule" | "skill";
};

type LegacyHit = {
	allowlist?: string;
	line: number;
	path: string;
	token: string;
};

type MetadataViolation = {
	field: string;
	reason: string;
};

const repoRoot = process.cwd();

const expectedBundledWorkflowSkills = ["autoresearch", "deep-interview", "ralplan", "ultragoal"] as const;
const expectedBundledRoleAgents = ["architect", "critic", "executor", "planner"] as const;
const expectedPackageScope = "@gajae-code/";
const expectedCliBins = ["gjc", "gjc-stats"] as const;
const expectedRootPackageName = "gajae-code";
const allowedUnscopedPackageNames = new Set([expectedRootPackageName]);
const rootPublicMetadataFields = ["name", "description", "homepage", "repository", "bugs"] as const;
const rootLegacyScriptKeys = new Set(["test:py"]);

const ignoredDirs = new Set([".git", "node_modules", ".gjc", "dist", "build", "coverage", ".turbo"]);
const ignoredFiles = new Set(["bun.lock", "Cargo.lock"]);
const ignoredExtensions = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".node", ".wasm", ".pdf"]);

const forbiddenLegacyTokens = ["@oh-my" + "-pi", "oh-my" + "-pi", "om" + "p"] as const;
const legacyTokenPatterns = forbiddenLegacyTokens.map(token => ({
	token,
	pattern: new RegExp(token === "om" + "p" ? String.raw`\b${token}\b` : token.replaceAll("-", String.raw`\-`), "gi"),
}));

const legacyAllowlist = [
	{
		name: "attribution-and-license",
		path: /(^LICENSE$|(^|\/)(CHANGELOG|NOTICE|AUTHORS)\.md$)/,
		rationale: "Historical attribution may mention upstream names.",
	},
	{
		name: "compatibility-docs",
		path: /^docs\/(environment-variables|python-repl|task-agent-discovery|REBRANDING_PLAN_260525)\.md$/,
		rationale: "Compatibility docs and the approved rebranding plan may describe retained legacy env/protocol names and historical boundaries.",
	},
	{
		name: "tool-and-extension-reference-docs",
		path: /^docs\/(tools\/|skills\/|extension-loading|plugin-manager-installer-plumbing|natives-(addon-loader-runtime|architecture|build-release-debugging)|notebook-tool-runtime)/,
		rationale: "Reference docs may name retained internal protocols, artifacts, and compatibility paths without presenting them as the current product brand.",
	},
	{
		name: "rust-porting-upstream-provenance",
		path: /^(docs\/rust-porting-inventory\.md|docs\/rust-porting\/[^/]+|scripts\/verify-rust-porting-inventory(\.test)?\.ts)$/,
		rationale: "The Rust porting inventory must name the upstream repository and pinned commit that vendored code is copied from (MIT attribution).",
	},
	{
		name: "acp-idle-reaper-legacy-sessions",
		path: /^scripts\/acp_idle_reaper_macos(_test)?\.py$/,
		rationale: "The macOS ACP idle reaper intentionally inspects legacy session and binary paths for the sessions it manages.",
	},

	{
		name: "external-acp-reaper-identity",
		path: /^scripts\/acp_idle_reaper_macos(?:_test)?\.py$/,
		token: "om" + "p",
		rationale: "The macOS reaper and its fixture identify an external ACP executable, not a GJC brand or alias.",
	},
	{
		name: "legacy-runtime-root-scripts",
		path: /^package\.json$/,
		rationale: "Specific root package scripts may reference retained legacy runtime roots while public metadata remains GJC-branded.",
	},
	{
		name: "runtime-compatibility-internals",
		path: /^packages\/(coding-agent|agent|ai|tui|utils|stats|natives)\//,
		rationale: "Runtime internals may retain legacy aliases while user-facing copy is rebranded.",
	},
] as const;

function readJson(file: string): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

function relative(file: string): string {
	return path.relative(repoRoot, file).replaceAll(path.sep, "/");
}

function walk(dir: string, files: string[] = []): string[] {
	if (!fs.existsSync(dir)) return files;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) {
			if (!ignoredDirs.has(entry.name)) walk(path.join(dir, entry.name), files);
			continue;
		}
		if (entry.isFile() && !ignoredFiles.has(entry.name) && !ignoredExtensions.has(path.extname(entry.name).toLowerCase())) files.push(path.join(dir, entry.name));
	}
	return files;
}

function listPackages(): PackageInventory[] {
	const packagesDir = path.join(repoRoot, "packages");
	if (!fs.existsSync(packagesDir)) return [];

	return fs
		.readdirSync(packagesDir, { withFileTypes: true })
		.filter(entry => entry.isDirectory())
		.map(entry => path.join(packagesDir, entry.name, "package.json"))
		.filter(file => fs.existsSync(file))
		.map(file => {
			const json = readJson(file);
			const bin = json.bin;
			const bins =
				typeof bin === "string"
					? [path.basename(String(json.name ?? ""))]
					: bin && typeof bin === "object"
						? Object.keys(bin as Record<string, unknown>)
						: [];
			return {
				bins,
				name: String(json.name ?? ""),
				path: relative(file),
				version: typeof json.version === "string" ? json.version : undefined,
			};
		});
}

function listDefinitionFiles(dir: string, type: VisibleDefinition["type"], extensions: readonly string[]) {
	const full = path.join(repoRoot, dir);
	if (!fs.existsSync(full)) return [];
	return fs
		.readdirSync(full, { withFileTypes: true })
		.filter(entry => entry.isFile() && extensions.some(extension => entry.name.endsWith(extension)))
		.map(entry => {
			const extension = extensions.find(candidate => entry.name.endsWith(candidate));
			return {
				name: extension ? entry.name.slice(0, -extension.length) : entry.name,
				path: `${dir}/${entry.name}`,
				type,
			};
		});
}

function listSkillDirs(dir: string): VisibleDefinition[] {
	const full = path.join(repoRoot, dir);
	if (!fs.existsSync(full)) return [];
	return fs
		.readdirSync(full, { withFileTypes: true })
		.filter(entry => entry.isDirectory() && fs.existsSync(path.join(full, entry.name, "SKILL.md")))
		.map(entry => ({ name: entry.name, path: `${dir}/${entry.name}/SKILL.md`, type: "skill" }));
}

function listVisibleDefinitions(): VisibleDefinition[] {
	return [
		...listSkillDirs(".gjc/skills"),
		...listDefinitionFiles(".gjc/agents", "agent", [".md", ".toml"]),
		...listDefinitionFiles(".gjc/commands", "command", [".md"]),
		...listDefinitionFiles(".gjc/rules", "rule", [".md"]),
	].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function listBundledWorkflowSkills(): VisibleDefinition[] {
	return listSkillDirs("packages/coding-agent/src/defaults/gjc/skills").sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function listBundledRoleAgents(): VisibleDefinition[] {
	return listDefinitionFiles("packages/coding-agent/src/prompts/agents", "agent", [".md"])
		.filter(def => expectedBundledRoleAgents.includes(def.name as (typeof expectedBundledRoleAgents)[number]))
		.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

function allowlistFor(filePath: string, line: string, token: string): string | undefined {
	if (filePath === "package.json") return rootScriptAllowlistFor(line);
	return legacyAllowlist.find(entry => entry.path.test(filePath) && (!("token" in entry) || entry.token === token))?.name;
}

function rootScriptAllowlistFor(line: string): string | undefined {
	const match = line.match(/^\s*"([^"]+)"\s*:/);
	if (!match) return undefined;
	return rootLegacyScriptKeys.has(match[1] ?? "") ? "legacy-runtime-root-scripts" : undefined;
}

function scanLegacyHits(): LegacyHit[] {
	const roots = [
		"README.md",
		"docs",
		"packages",
		"python",
		"scripts",
		".gjc/skills",
		".gjc/agents",
		".gjc/commands",
		".gjc/rules",
		".gjc/settings.json",
		"assets",
		"package.json",
		"Cargo.toml",
		"Dockerfile",
		"Dockerfile.dockerignore",
	];
	const files = roots.flatMap(root => {
		const full = path.join(repoRoot, root);
		if (!fs.existsSync(full)) return [];
		return fs.statSync(full).isDirectory() ? walk(full) : [full];
	});

	const hits: LegacyHit[] = [];
	for (const file of files) {
		const rel = relative(file);
		let content: string;
		try {
			const bytes = fs.readFileSync(file);
			// Binary assets are not brand surfaces, and decoding them as text produces
			// mojibake in which a compressed byte run can spell a legacy token. Skip
			// them by content rather than relying on the extension list alone.
			if (isBinary(bytes)) continue;
			content = bytes.toString("utf8");
		} catch {
			continue;
		}
		const lines = content.split(/\r?\n/);
		for (const [index, line] of lines.entries()) {
			for (const { token, pattern } of legacyTokenPatterns) {
				pattern.lastIndex = 0;
				if (pattern.test(line)) {
					hits.push({ allowlist: allowlistFor(rel, line, token), line: index + 1, path: rel, token });
				}
			}
		}
	}
	return hits;
}

/** Bytes inspected when classifying a file as text or binary, matching git's sniff window. */
const binarySniffBytes = 8000;

/**
 * Trim a trailing UTF-8 sequence the sniff window cut in half.
 *
 * Without this, a valid UTF-8 text file longer than the window decodes as
 * invalid purely because its last multibyte character was split, and the file
 * would be misclassified as binary.
 */
function trimSplitUtf8Sequence(window: Buffer, truncated: boolean): Buffer {
	if (!truncated) return window;
	for (let back = 1; back <= 3 && back <= window.length; back++) {
		const byte = window[window.length - back]!;
		if ((byte & 0b1100_0000) === 0b1000_0000) continue; // continuation byte; keep walking back
		const expected = byte >= 0b1111_0000 ? 4 : byte >= 0b1110_0000 ? 3 : byte >= 0b1100_0000 ? 2 : 1;
		return expected > back ? window.subarray(0, window.length - back) : window;
	}
	return window;
}

/**
 * Conservative text/binary classification.
 *
 * A NUL byte is decisive, but plenty of binary assets carry none — a PNG, a
 * woff2 font, or a compiled addon can be NUL-free in its first block while
 * still decoding into mojibake that spells a legacy token. Extension lists
 * cannot close that hole either, because `walk()` includes arbitrary unknown
 * extensions. So the classifier also rejects content that is not valid UTF-8
 * and content dominated by non-text control bytes, and only then treats the
 * file as a brand surface.
 */
function isBinary(bytes: Buffer): boolean {
	if (bytes.length === 0) return false;
	const truncated = bytes.length > binarySniffBytes;
	const window = trimSplitUtf8Sequence(bytes.subarray(0, binarySniffBytes), truncated);
	if (window.includes(0)) return true;
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(window);
	} catch {
		return true;
	}
	let nonText = 0;
	for (const byte of window) {
		const printable = byte >= 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0c || byte === 0x0d;
		if (!printable || byte === 0x7f) nonText++;
	}
	return nonText / window.length > 0.3;
}

function collectRootMetadataViolations(): MetadataViolation[] {
	const rootPackage = readJson(path.join(repoRoot, "package.json"));
	const violations: MetadataViolation[] = [];
	if (rootPackage.name !== expectedRootPackageName) {
		violations.push({ field: "name", reason: `expected ${expectedRootPackageName}, found ${String(rootPackage.name ?? "<missing>")}` });
	}

	for (const field of rootPublicMetadataFields) {
		const value = rootPackage[field];
		const serialized = typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
		for (const { token, pattern } of legacyTokenPatterns) {
			pattern.lastIndex = 0;
			if (pattern.test(serialized)) {
				violations.push({ field, reason: `contains legacy token ${token}` });
			}
		}
	}

	return violations;
}

const packages = listPackages();
const visibleDefinitions = listVisibleDefinitions();
const bundledWorkflowSkills = listBundledWorkflowSkills();
const bundledRoleAgents = listBundledRoleAgents();
const legacyHits = scanLegacyHits();
const unexpectedDefinitions = visibleDefinitions;
const unexpectedBundledWorkflowSkills = bundledWorkflowSkills.filter(def => !expectedBundledWorkflowSkills.includes(def.name as (typeof expectedBundledWorkflowSkills)[number]));
const unexpectedBundledRoleAgents = bundledRoleAgents.filter(def => !expectedBundledRoleAgents.includes(def.name as (typeof expectedBundledRoleAgents)[number]));
const missingBundledWorkflowSkills = expectedBundledWorkflowSkills.filter(name => !bundledWorkflowSkills.some(def => def.name === name));
const missingBundledRoleAgents = expectedBundledRoleAgents.filter(name => !bundledRoleAgents.some(def => def.name === name));
const nonGajaePackages = packages.filter(pkg => pkg.name && !pkg.name.startsWith(expectedPackageScope) && !allowedUnscopedPackageNames.has(pkg.name));
const observedBins = [...new Set(packages.flatMap(pkg => pkg.bins))].sort();
const missingBins = expectedCliBins.filter(bin => !observedBins.includes(bin));
const unexpectedLegacyHits = legacyHits.filter(hit => !hit.allowlist);
const rootMetadataViolations = collectRootMetadataViolations();

const report = {
	allowlists: {
		cliBins: expectedCliBins,
		bundledRoleAgents: expectedBundledRoleAgents,
		bundledWorkflowSkills: expectedBundledWorkflowSkills,
		legacyReferences: legacyAllowlist.map(entry => ({ name: entry.name, rationale: entry.rationale })),
		packageScope: expectedPackageScope,
		visibleDefinitions: [],
	},
	inventory: {
		bundledRoleAgents,
		bundledWorkflowSkills,
		legacyHits: {
			allowlisted: legacyHits.length - unexpectedLegacyHits.length,
			unexpected: unexpectedLegacyHits.slice(0, 50),
		},
		packages,
		visibleDefinitions,
	},
	violations: {
		missingBins,
		missingBundledRoleAgents,
		missingBundledWorkflowSkills,
		nonGajaePackages,
		rootMetadataViolations,
		unexpectedBundledRoleAgents,
		unexpectedBundledWorkflowSkills,
		unexpectedDefinitions,
		unexpectedLegacyHitCount: unexpectedLegacyHits.length,
	},
};

if (process.argv.includes("--json")) {
	console.log(JSON.stringify(report, null, 2));
} else {
	console.log("Rebrand inventory allowlists");
	console.log(JSON.stringify(report.allowlists, null, 2));
	console.log("Rebrand inventory summary");
	console.log(
		JSON.stringify(
			{
				legacyHits: report.inventory.legacyHits,
				bundledRoleAgents: bundledRoleAgents.map(def => `${def.type}:${def.name}`),
				bundledWorkflowSkills: bundledWorkflowSkills.map(def => `${def.type}:${def.name}`),
				packageCount: packages.length,
				visibleDefinitions: visibleDefinitions.map(def => `${def.type}:${def.name}`),
				violations: report.violations,
			},
			null,
			2,
		),
	);
}

if (process.argv.includes("--strict")) {
	const hasViolation =
		missingBins.length > 0 ||
		missingBundledRoleAgents.length > 0 ||
		missingBundledWorkflowSkills.length > 0 ||
		nonGajaePackages.length > 0 ||
		rootMetadataViolations.length > 0 ||
		unexpectedBundledRoleAgents.length > 0 ||
		unexpectedBundledWorkflowSkills.length > 0 ||
		unexpectedDefinitions.length > 0 ||
		unexpectedLegacyHits.length > 0;
	if (hasViolation) process.exit(1);
}
