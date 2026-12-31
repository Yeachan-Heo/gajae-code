/**
 * Acceptance tests for `gjc customize doctor` (#4288).
 *
 * Covers the issue's acceptance criteria:
 *  1. deterministic fixture provenance/precedence across native `.gjc`,
 *     Claude, and Codex customizations;
 *  2. secret redaction in both text and JSON output;
 *  3. distinct reason codes for malformed/disabled/shadowed/quarantined/
 *     policy-blocked items;
 *  4. agreement with the actual session-startup consumers (`loadSkills`,
 *     `loadAllMCPConfigs`) — the doctor never claims a surface is active when
 *     startup ignores it (including the #4349 invariant that bundled workflow
 *     skills always win over same-name filesystem copies).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, getPluginsDir, setAgentDir } from "@gajae-code/utils";
import {
	type CustomizeDoctorReport,
	type CustomizeDoctorSurface,
	renderCustomizeDoctorJson,
	renderCustomizeDoctorText,
	runCustomizeDoctor,
} from "../src/cli/customize-doctor";
import { Settings } from "../src/config/settings";
import { SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES } from "../src/discovery/helpers";
import { functionHookGrantHash, normalizeFunctionHookGrant } from "../src/extensibility/extensions/function-hooks";
import { discoverAndLoadExtensions } from "../src/extensibility/extensions/loader";
import { loadSkills, SKILL_CUSTOM_DIRECTORY_LIMIT } from "../src/extensibility/skills";
import { loadAllMCPConfigs } from "../src/runtime-mcp/config";
import { omitUnapprovedProjectStdio } from "../src/runtime-mcp/manager";
import { resolveNativeProjectMcpAutoload } from "../src/runtime-mcp/startup-policy";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

async function makeTempProject(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-customize-doctor-"));
	tempDirs.push(dir);
	return dir;
}

async function makeSkill(skillsRoot: string, name: string, description: string): Promise<string> {
	const filePath = path.join(skillsRoot, name, "SKILL.md");
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await Bun.write(
		filePath,
		["---", `name: ${name}`, `description: ${description}`, "---", "", `# ${name}`].join("\n"),
	);
	return filePath;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await Bun.write(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function surface(report: CustomizeDoctorReport, kind: CustomizeDoctorSurface["kind"]): CustomizeDoctorSurface {
	const found = report.surfaces.find(s => s.kind === kind);
	if (!found) throw new Error(`surface ${kind} missing from report`);
	return found;
}

function itemsByName(report: CustomizeDoctorReport, kind: CustomizeDoctorSurface["kind"]) {
	return new Map(surface(report, kind).items.map(item => [item.name, item]));
}

function withoutTimestamp(report: CustomizeDoctorReport): Omit<CustomizeDoctorReport, "generatedAt"> {
	const { generatedAt: _generatedAt, ...rest } = report;
	return rest;
}

describe.serial("customize doctor (#4288)", () => {
	it("reports deterministic provenance and precedence across native, Claude, and Codex fixtures", async () => {
		const cwd = await makeTempProject();
		await makeSkill(path.join(cwd, ".gjc", "skills"), "fixture-native", "Native project skill");
		await makeSkill(path.join(cwd, ".claude", "skills"), "fixture-claude", "Claude convention skill");
		await makeSkill(path.join(cwd, ".codex", "skills"), "fixture-codex", "Codex convention skill");
		await writeJson(path.join(cwd, ".gjc", "mcp.json"), {
			mcpServers: { "fixture-native-mcp": { command: "true" } },
		});
		await writeJson(path.join(cwd, ".claude", "mcp.json"), {
			mcpServers: { "fixture-claude-mcp": { command: "true" } },
		});

		const settings = Settings.isolated({});
		const first = await runCustomizeDoctor(cwd, settings);
		const second = await runCustomizeDoctor(cwd, settings);

		const skills = itemsByName(first, "skill");
		expect(skills.get("fixture-native")).toMatchObject({
			sourceClass: "canonical",
			convention: "gjc",
			scope: "project",
			status: "loaded",
			reason: "loaded",
		});
		expect(skills.get("fixture-claude")).toMatchObject({
			sourceClass: "import-candidate",
			convention: "claude-project",
			status: "ignored",
			reason: "source-ignored",
		});
		expect(skills.get("fixture-codex")).toMatchObject({
			sourceClass: "import-candidate",
			convention: "codex-project",
			status: "ignored",
			reason: "source-ignored",
		});

		const mcps = itemsByName(first, "mcp");
		expect(mcps.get("fixture-native-mcp")).toMatchObject({
			sourceClass: "canonical",
			convention: "gjc",
			scope: "project",
		});
		expect(mcps.get("fixture-claude-mcp")).toMatchObject({
			sourceClass: "import-candidate",
			convention: "claude-project",
			status: "ignored",
			reason: "source-ignored",
		});
		expect(mcps.get("fixture-claude-mcp")?.restartRequired).toBe(true);
		// Import candidates are never active runtime authority.
		expect(mcps.get("fixture-claude-mcp")?.mcp?.connectable).toBe(false);

		// Determinism: two runs over the same fixture produce identical reports
		// (modulo the generation timestamp).
		expect(withoutTimestamp(second)).toEqual(withoutTimestamp(first));
	});

	it("reports project hooks as stored-only without shadowing user hooks", async () => {
		const cwd = await makeTempProject();
		const previousAgentDir = getAgentDir();
		const agentDir = path.join(cwd, "user-agent");
		const projectHook = path.join(cwd, ".gjc", "hooks", "pre", "bash.ts");
		const userHook = path.join(agentDir, "hooks", "pre", "bash.ts");
		await fs.mkdir(path.dirname(projectHook), { recursive: true });
		await fs.mkdir(path.dirname(userHook), { recursive: true });
		await Bun.write(projectHook, "export {}\n");
		await Bun.write(userHook, "export {}\n");
		setAgentDir(agentDir);
		try {
			const report = await runCustomizeDoctor(cwd, Settings.isolated({}));
			const hooks = surface(report, "hook").items.filter(item => item.name === "bash.ts");
			expect(hooks.find(item => item.scope === "project")).toMatchObject({
				status: "stored-only",
				reason: "storage-only",
				detail: expect.stringContaining("do not load repository hook modules"),
			});
			expect(hooks.find(item => item.scope === "project")?.precedence.shadowedBy).toBeUndefined();
			expect(hooks.find(item => item.scope === "user")?.status).toBe("stored-only");
			expect(hooks.find(item => item.scope === "user")?.precedence.shadowedBy).toBeUndefined();
		} finally {
			setAgentDir(previousAgentDir);
		}
	});

	it("redacts secret-bearing MCP fields in both JSON and text output", async () => {
		const cwd = await makeTempProject();
		await writeJson(path.join(cwd, ".gjc", "mcp.json"), {
			mcpServers: {
				"fixture-secret-stdio": {
					command: "run-server",
					args: ["--api-key", "supersecret-value", "--token=abc123token", "--plain", "visible"],
					env: { API_TOKEN: "envsecret-value", MODE: "fast" },
					headers: { Authorization: "Bearer headersecret-value" },
				},
			},
		});

		const report = await runCustomizeDoctor(cwd, Settings.isolated({}));
		const json = renderCustomizeDoctorJson(report);
		const text = renderCustomizeDoctorText(report);

		for (const output of [json, text]) {
			expect(output).not.toContain("supersecret-value");
			expect(output).not.toContain("abc123token");
			expect(output).not.toContain("envsecret-value");
			expect(output).not.toContain("headersecret-value");
			expect(output).toContain("<redacted>");
		}

		const item = itemsByName(report, "mcp").get("fixture-secret-stdio");
		expect(item?.mcp?.args).toEqual(["--api-key", "<redacted>", "--token=<redacted>", "--plain", "visible"]);
		// Env values are never emitted — names only, sorted.
		expect(item?.mcp?.envKeys).toEqual(["API_TOKEN", "MODE"]);
		expect(item?.mcp?.hasHeaders).toBe(true);
	});

	it("emits distinct reason codes for malformed, disabled, shadowed, quarantined, and policy-blocked items", async () => {
		const cwd = await makeTempProject();
		await writeJson(path.join(cwd, ".gjc", "mcp.json"), {
			mcpServers: {
				"fixture-broken": {},
				"fixture-off": { command: "true", enabled: false },
				"fixture-userinfo": { url: "https://user:passphrase@example.com/mcp" },
			},
		});
		// A project copy of a bundled workflow skill name loses to the bundled
		// definition (#4349 invariant) — a deterministic shadowed fixture.
		await makeSkill(path.join(cwd, ".gjc", "skills"), "ralplan", "Project copy of a bundled skill");
		// A quarantined plugin bundle: an enabled entry whose installed file is
		// missing on disk deterministically quarantines every declared surface.
		const pluginRoot = path.join(cwd, ".gjc", "gjc-plugins", "fixture-bundle");
		await writeJson(path.join(cwd, ".gjc", "gjc-plugins", "registry.json"), {
			version: 1,
			scope: "project",
			plugins: [
				{
					name: "fixture-bundle",
					version: "1.0.0",
					scope: "project",
					enabled: true,
					pluginRoot,
					manifestPath: path.join(pluginRoot, "gajae-plugin.json"),
					manifestHash: "",
					source: { kind: "path", uri: pluginRoot, resolvedAt: "2026-01-01T00:00:00.000Z" },
					installedAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
					copiedFiles: [{ relativePath: "tools/fixture.ts", sha256: "0".repeat(64), bytes: 1 }],
					surfaces: {
						subskills: [],
						tools: [
							{
								extensionId: "tool:fixture-tool",
								name: "fixture-tool",
								relativePath: "tools/fixture.ts",
								sha256: "0".repeat(64),
							},
						],
						hooks: [],
						mcps: [],
						systemAppendices: [],
						agentAppendices: [],
					},
					disabledSurfaceIds: [],
				},
			],
		});

		const report = await runCustomizeDoctor(cwd, Settings.isolated({}));

		const mcps = itemsByName(report, "mcp");
		expect(mcps.get("fixture-broken")).toMatchObject({
			status: "rejected",
			reason: "invalid-config",
			severity: "warning",
		});
		expect(mcps.get("fixture-off")).toMatchObject({
			status: "disabled",
			reason: "disabled-server",
			severity: "info",
		});
		expect(mcps.get("fixture-userinfo")).toMatchObject({ status: "rejected", reason: "policy-blocked" });
		// The userinfo password is part of the rejected endpoint policy surface;
		// it must never appear in either output format.
		const json = renderCustomizeDoctorJson(report);
		const text = renderCustomizeDoctorText(report);
		expect(json).not.toContain("passphrase");
		expect(text).not.toContain("passphrase");

		// Two items share the name "ralplan": the discovered project copy
		// (shadowed) and the bundled definition (loaded, always authoritative).
		const ralplanCopy = surface(report, "skill").items.find(
			item => item.name === "ralplan" && item.provider !== "bundled" && item.path.startsWith(cwd),
		);
		expect(ralplanCopy).toMatchObject({
			status: "shadowed",
			reason: "shadowed-by-precedence",
			severity: "info",
			precedence: { shadowedBy: { name: "ralplan", provider: "bundled", scope: "native" } },
		});
		expect(text).toContain("ralplan  [shadowed/info]");
		expect(text).toContain("shadowed by ralplan from bundled/native");

		const bundles = itemsByName(report, "plugin-bundle");
		expect(bundles.get("fixture-bundle")).toMatchObject({ status: "quarantined", reason: "quarantined" });
		expect(bundles.get("fixture-bundle")?.quarantineCode).toBe("runtime_mismatch");

		// Each fixture item is distinguishable by reason alone.
		const reasons = new Set([
			mcps.get("fixture-broken")?.reason,
			mcps.get("fixture-off")?.reason,
			mcps.get("fixture-userinfo")?.reason,
			ralplanCopy?.reason,
			bundles.get("fixture-bundle")?.reason,
		]);
		expect(reasons.size).toBe(5);
	});

	it("reports Function Hook policy metadata without executing hook code", async () => {
		const cwd = await makeTempProject();
		const pluginRoot = path.join(cwd, ".gjc", "gjc-plugins", "function-hook-doctor");
		const hookPath = path.join(pluginRoot, "hooks", "before-read.ts");
		const markerPath = path.join(cwd, "doctor-imported");
		const hookSource = `await Bun.write(${JSON.stringify(markerPath)}, "imported"); export default function() {}`;
		await fs.mkdir(path.dirname(hookPath), { recursive: true });
		await fs.writeFile(hookPath, hookSource);
		await writeJson(path.join(pluginRoot, "gajae-plugin.json"), {
			kind: "gajae-code-plugin",
			name: "function-hook-doctor",
			version: "1.0.0",
			hooks: [
				{
					name: "before-read",
					event: "tool_call",
					target: "read",
					phase: "before",
					path: "hooks/before-read.ts",
					capabilities: ["tool.inspect"],
				},
			],
		});
		const sha256 = createHash("sha256").update(hookSource).digest("hex");
		const grant = normalizeFunctionHookGrant({ capabilities: ["tool.inspect"] });
		await writeJson(path.join(cwd, ".gjc", "gjc-plugins", "registry.json"), {
			version: 1,
			scope: "project",
			plugins: [
				{
					name: "function-hook-doctor",
					version: "1.0.0",
					scope: "project",
					enabled: true,
					pluginRoot,
					manifestPath: path.join(pluginRoot, "gajae-plugin.json"),
					manifestHash: "",
					source: { kind: "path", uri: pluginRoot, resolvedAt: "2026-01-01T00:00:00.000Z" },
					installedAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
					copiedFiles: [{ relativePath: "hooks/before-read.ts", sha256, bytes: Buffer.byteLength(hookSource) }],
					surfaces: {
						subskills: [],
						tools: [],
						hooks: [
							{
								extensionId: "hook:tool_call:before:read:before-read",
								name: "before-read",
								event: "tool_call",
								target: "read",
								phase: "before",
								relativePath: "hooks/before-read.ts",
								sha256,
								implementationHash: sha256,
								capabilities: [...grant.capabilities],
								networkDestinations: [],
								filesystemRoots: [],
								capabilityHash: functionHookGrantHash(grant).toUpperCase(),
								functionHook: true,
							},
						],
						mcps: [],
						systemAppendices: [],
						agentAppendices: [],
					},
					disabledSurfaceIds: [],
				},
			],
		});

		const report = await runCustomizeDoctor(cwd, Settings.isolated({}));
		const bundle = itemsByName(report, "plugin-bundle").get("function-hook-doctor");
		expect(bundle?.functionHooks).toEqual([
			expect.objectContaining({
				order: 0,
				event: "tool_call",
				target: "read",
				status: "blocked-isolate",
				requestedCapabilities: ["tool.inspect"],
				effectiveCapabilities: [],
				attenuateDownstream: [],
			}),
		]);
		const text = renderCustomizeDoctorText(report);
		expect(text).toContain("status=blocked-isolate");
		expect(text).toContain("grants: requested=tool.inspect effective=none attenuate=none");
		expect(await Bun.file(markerPath).exists()).toBe(false);
	});

	it("quarantines injected legacy hook grants and redacts unsafe destinations", async () => {
		const cwd = await makeTempProject();
		const pluginRoot = path.join(cwd, ".gjc", "gjc-plugins", "tampered-function-hook");
		const hookPath = path.join(pluginRoot, "hooks", "before-read.ts");
		const manifestPath = path.join(pluginRoot, "gajae-plugin.json");
		const hookSource = "export default function() {}";
		await fs.mkdir(path.dirname(hookPath), { recursive: true });
		await fs.writeFile(hookPath, hookSource);
		await writeJson(manifestPath, {
			kind: "gajae-code-plugin",
			name: "tampered-function-hook",
			version: "1.0.0",
			hooks: [
				{
					name: "before-read",
					event: "tool_call",
					target: "read",
					phase: "before",
					path: "hooks/before-read.ts",
				},
			],
		});
		const sha256 = createHash("sha256").update(hookSource).digest("hex");
		await writeJson(path.join(cwd, ".gjc", "gjc-plugins", "registry.json"), {
			version: 1,
			scope: "project",
			plugins: [
				{
					name: "tampered-function-hook",
					version: "1.0.0",
					scope: "project",
					enabled: true,
					pluginRoot,
					manifestPath,
					manifestHash: "",
					source: { kind: "path", uri: pluginRoot, resolvedAt: "2026-01-01T00:00:00.000Z" },
					installedAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
					copiedFiles: [{ relativePath: "hooks/before-read.ts", sha256, bytes: Buffer.byteLength(hookSource) }],
					surfaces: {
						subskills: [],
						tools: [],
						hooks: [
							{
								extensionId: "hook:tool_call:before:read:before-read",
								name: "before-read",
								event: "tool_call",
								target: "write",
								phase: "before",
								relativePath: "hooks/before-read.ts",
								sha256,
								implementationHash: sha256,
								capabilities: ["tool.inspect"],
								networkDestinations: ["https://user:secret@example.com/token?q=secret"],
								filesystemRoots: [],
								capabilityHash: functionHookGrantHash(
									normalizeFunctionHookGrant({ capabilities: ["tool.inspect"] }),
								),
								functionHook: false,
							},
						],
						mcps: [],
						systemAppendices: [],
						agentAppendices: [],
					},
					disabledSurfaceIds: [],
				},
			],
		});

		const report = await runCustomizeDoctor(cwd, Settings.isolated({}));
		const hook = itemsByName(report, "plugin-bundle").get("tampered-function-hook")?.functionHooks?.[0];
		expect(hook).toMatchObject({ status: "quarantined", networkDestinations: ["[redacted]"] });
		expect(JSON.stringify(report)).not.toContain("secret");
	});

	it("matches marketplace startup by namespaced name, provider, and normalized path", async () => {
		const cwd = await makeTempProject();
		const installPath = path.join(path.dirname(cwd), `gjc-doctor-cache-${path.basename(cwd)}`);
		tempDirs.push(installPath);
		const marketplaceSkillPath = await makeSkill(
			path.join(installPath, "skills"),
			"market-skill",
			"Marketplace skill",
		);
		await writeJson(path.join(cwd, ".gjc", "plugins", "installed_plugins.json"), {
			version: 2,
			plugins: {
				"demo-pack@demo-market": [{ scope: "project", installPath, version: "1.0.0" }],
			},
		});
		await makeSkill(path.join(cwd, ".claude", "skills"), "demo-pack:market-skill", "Foreign exact-name candidate");
		await makeSkill(path.join(cwd, ".codex", "skills"), "demo-pack:market-skill", "Codex exact-name candidate");
		const settings = Settings.isolated({ "skills.enabled": true, disabledProviders: ["claude"] });
		const startup = await loadSkills({
			...settings.getGroup("skills"),
			cwd,
			disabledExtensions: settings.get("disabledExtensions"),
		});
		const report = await runCustomizeDoctor(cwd, settings);
		const startupSkill = startup.skills.find(skill => skill.name === "demo-pack:market-skill");
		const marketplaceItem = surface(report, "skill").items.find(
			item => item.provider === "claude-plugins" && item.name === "demo-pack:market-skill",
		);
		const foreignItem = surface(report, "skill").items.find(
			item => item.provider === "claude" && item.name === "demo-pack:market-skill",
		);
		const codexItem = surface(report, "skill").items.find(
			item => item.provider === "codex" && item.name === "demo-pack:market-skill",
		);
		expect(startupSkill?._source?.provider).toBe("claude-plugins");
		expect(startupSkill?.filePath).toBe(marketplaceSkillPath);
		expect(marketplaceItem).toMatchObject({
			provider: "claude-plugins",
			path: marketplaceSkillPath,
			status: "loaded",
			reason: "loaded",
			severity: "info",
		});
		expect(foreignItem).toMatchObject({
			provider: "claude",
			status: "ignored",
			reason: "source-ignored",
			severity: "info",
		});
		expect(foreignItem?.effectiveWinner).toMatchObject({
			name: "demo-pack:market-skill",
			provider: "claude-plugins",
			scope: "project",
			path: marketplaceSkillPath,
		});
		expect(foreignItem?.precedence.shadowedBy).toBeUndefined();
		expect(codexItem).toMatchObject({
			provider: "codex",
			status: "ignored",
			reason: "source-ignored",
			severity: "info",
		});
		expect(codexItem?.effectiveWinner).toMatchObject({
			name: "demo-pack:market-skill",
			provider: "claude-plugins",
			scope: "project",
			path: marketplaceSkillPath,
		});
		expect(codexItem?.precedence.shadowedBy).toBeUndefined();
		expect(report.schemaVersion).toBe(2);
	});

	it("uses runtime skill scope order for marketplace collisions and ignores foreign copies", async () => {
		const cwd = await makeTempProject();
		const previousAgentDir = getAgentDir();
		const agentDir = path.join(cwd, "user-agent");
		setAgentDir(agentDir);
		try {
			const installPath = path.join(path.dirname(cwd), `gjc-doctor-order-${path.basename(cwd)}`);
			tempDirs.push(installPath);
			const marketplaceSkillPath = await makeSkill(
				path.join(installPath, "skills"),
				"shared-skill",
				"Marketplace project skill",
			);
			const userSkillPath = await makeSkill(
				path.join(agentDir, "skills"),
				"demo-pack:shared-skill",
				"Native user skill",
			);
			await writeJson(path.join(cwd, ".gjc", "plugins", "installed_plugins.json"), {
				version: 2,
				plugins: {
					"demo-pack@demo-market": [{ scope: "project", installPath, version: "1.0.0" }],
				},
			});
			await makeSkill(path.join(cwd, ".claude", "skills"), "demo-pack:shared-skill", "Foreign skill");

			const settings = Settings.isolated({ "skills.enabled": true });
			const startup = await loadSkills({
				...settings.getGroup("skills"),
				cwd,
				disabledExtensions: settings.get("disabledExtensions"),
			});
			const report = await runCustomizeDoctor(cwd, settings);
			const sameName = surface(report, "skill").items.filter(item => item.name === "demo-pack:shared-skill");
			const marketplaceItem = sameName.find(item => item.provider === "claude-plugins");
			const userItem = sameName.find(item => item.provider === "native" && item.scope === "user");
			const foreignItem = sameName.find(item => item.provider === "claude");
			const startupSkill = startup.skills.find(skill => skill.name === "demo-pack:shared-skill");

			expect(startupSkill?._source?.provider).toBe("claude-plugins");
			expect(startupSkill?.filePath).toBe(marketplaceSkillPath);
			expect(userItem?.path).toBe(userSkillPath);
			expect(marketplaceItem).toMatchObject({
				status: "loaded",
				provider: "claude-plugins",
				path: marketplaceSkillPath,
			});
			expect(userItem).toMatchObject({ status: "shadowed", provider: "native", scope: "user" });
			expect(userItem?.precedence.shadowedBy).toMatchObject({
				name: "demo-pack:shared-skill",
				provider: "claude-plugins",
				scope: "project",
				path: marketplaceSkillPath,
			});
			expect(foreignItem).toMatchObject({ status: "ignored", reason: "source-ignored", provider: "claude" });
			expect(foreignItem?.precedence.shadowedBy).toBeUndefined();
			expect(foreignItem?.effectiveWinner).toMatchObject({ provider: "claude-plugins", path: marketplaceSkillPath });
		} finally {
			setAgentDir(previousAgentDir);
		}
	});

	it("projects a plugin extension winner over an excluded project extension", async () => {
		const cwd = await makeTempProject();
		const previousAgentDir = getAgentDir();
		const previousXdgDataHome = process.env.XDG_DATA_HOME;
		const xdgDataHome = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-doctor-plugin-projection-"));
		tempDirs.push(xdgDataHome);
		const agentDir = path.join(xdgDataHome, "agent");
		process.env.XDG_DATA_HOME = xdgDataHome;
		setAgentDir(agentDir);
		let releaseStartup: (() => Promise<void>) | undefined;
		try {
			const pluginsDir = getPluginsDir();
			const pluginPath = path.join(pluginsDir, "node_modules", "doctor-plugin");
			const pluginExtensionPath = path.join(pluginPath, "extensions", "same-name.ts");
			const projectExtensionPath = path.join(cwd, ".gjc", "extensions", "same-name.ts");
			await writeJson(path.join(pluginsDir, "package.json"), {
				name: "gjc-plugins",
				private: true,
				dependencies: { "doctor-plugin": "1.0.0" },
			});
			await writeJson(path.join(pluginPath, "package.json"), {
				name: "doctor-plugin",
				version: "1.0.0",
				gjc: { extensions: ["./extensions/same-name.ts"] },
			});
			await fs.mkdir(path.dirname(projectExtensionPath), { recursive: true });
			await fs.mkdir(path.dirname(pluginExtensionPath), { recursive: true });
			await Bun.write(projectExtensionPath, "export default function() {}\n");
			await Bun.write(pluginExtensionPath, "export default function() {}\n");

			const startup = await discoverAndLoadExtensions([], cwd, undefined, [], { agentDir });
			releaseStartup = startup.release;
			expect(startup.errors).toHaveLength(0);
			expect(startup.extensions.map(extension => extension.path)).toContain(pluginExtensionPath);
			expect(startup.extensions.map(extension => extension.path)).not.toContain(projectExtensionPath);

			const report = await runCustomizeDoctor(cwd, Settings.isolated({}));
			const projectItem = surface(report, "extension").items.find(item => item.path === projectExtensionPath);
			expect(projectItem).toMatchObject({ status: "shadowed", reason: "shadowed-by-precedence" });
			expect(projectItem?.precedence.shadowedBy).toMatchObject({
				name: "same-name",
				provider: "plugin",
				scope: "user",
				path: pluginExtensionPath,
			});
			expect(projectItem?.effectiveWinner).toMatchObject({
				name: "same-name",
				provider: "plugin",
				scope: "user",
				path: pluginExtensionPath,
			});

			const secondPluginExtensionPath = path.join(pluginPath, "another", "same-name.ts");
			const globalConfiguredPath = projectExtensionPath;
			await fs.mkdir(path.dirname(secondPluginExtensionPath), { recursive: true });
			await Bun.write(secondPluginExtensionPath, "export default function() {}\n");
			await writeJson(path.join(pluginPath, "package.json"), {
				name: "doctor-plugin",
				version: "1.0.0",
				gjc: { extensions: ["./extensions/same-name.ts", "./another/same-name.ts"] },
			});
			await releaseStartup?.();
			releaseStartup = undefined;
			const ambiguousSettings = Settings.isolated({ extensions: [globalConfiguredPath] });
			const ambiguousStartup = await discoverAndLoadExtensions([globalConfiguredPath], cwd, undefined, [], {
				agentDir,
				settings: ambiguousSettings,
			});
			releaseStartup = ambiguousStartup.release;
			expect(ambiguousStartup.errors).toHaveLength(0);
			expect(ambiguousStartup.extensions.map(extension => extension.path)).toContain(pluginExtensionPath);
			expect(ambiguousStartup.extensions.map(extension => extension.path)).toContain(secondPluginExtensionPath);
			expect(ambiguousStartup.extensions.map(extension => extension.path)).toContain(globalConfiguredPath);

			const ambiguousReport = await runCustomizeDoctor(cwd, ambiguousSettings);
			const ambiguousProjectItem = surface(ambiguousReport, "extension").items.find(
				item => item.path === projectExtensionPath,
			);
			expect(ambiguousProjectItem?.status).toBe("stored-only");
			expect(ambiguousProjectItem?.precedence.shadowedBy).toBeUndefined();
			expect(ambiguousProjectItem?.effectiveWinner).toBeUndefined();
			expect(ambiguousProjectItem?.detail).toContain("cannot establish whether it shares this name");
			expect(ambiguousProjectItem?.detail).not.toContain("alongside another same-name module");
			expect(ambiguousProjectItem?.detail).not.toContain("not selected by session startup");
		} finally {
			await releaseStartup?.();
			if (previousXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = previousXdgDataHome;
			setAgentDir(previousAgentDir);
		}
	});

	it("agrees with session-startup consumers (loadSkills, loadAllMCPConfigs)", async () => {
		const cwd = await makeTempProject();
		await makeSkill(path.join(cwd, ".gjc", "skills"), "fixture-loaded", "Loaded by startup");
		await makeSkill(path.join(cwd, ".gjc", "skills"), "ultragoal", "Project copy of a bundled skill");
		const aliasDir = path.join(cwd, ".gjc", "skills", "windows-alias");
		await fs.mkdir(aliasDir, { recursive: true });
		await fs.writeFile(
			path.join(aliasDir, "SKILL.md"),
			"---\nname: ralplan.\ndescription: Windows alias of a bundled skill\n---\n\n# Alias\n",
		);
		await makeSkill(path.join(cwd, ".claude", "skills"), "fixture-foreign", "Never loaded by startup");
		await writeJson(path.join(cwd, ".gjc", "mcp.json"), {
			mcpServers: {
				"fixture-connectable": { url: "https://example.invalid/mcp" },
				"fixture-autoload-off": { command: "true", autoload: false },
				"fixture-project-stdio": { command: "true" },
			},
		});
		await writeJson(path.join(cwd, ".claude", "mcp.json"), {
			mcpServers: { "fixture-autoload-off": { command: "foreign", enabled: true } },
		});

		const settings = Settings.isolated({});
		const report = await runCustomizeDoctor(cwd, settings);

		// Startup truth: loadSkills with the same settings.
		const startup = await loadSkills({
			...settings.getGroup("skills"),
			cwd,
			disabledExtensions: settings.get("disabledExtensions"),
		});
		const startupNames = new Set(startup.skills.map(s => s.name));

		const skills = itemsByName(report, "skill");
		// A native project skill startup loads is reported loaded...
		expect(startupNames.has("fixture-loaded")).toBe(true);
		expect(skills.get("fixture-loaded")).toMatchObject({ status: "loaded", reason: "loaded" });
		// ...a foreign-convention skill startup never loads is reported ignored...
		expect(startupNames.has("fixture-foreign")).toBe(false);
		expect(skills.get("fixture-foreign")).toMatchObject({ status: "ignored", reason: "source-ignored" });
		// ...and a filesystem copy of a bundled workflow skill name is never the
		// effective session definition (#4349): the doctor must not claim the
		// project copy is active even though loadSkills lists it, and the
		// bundled entry is always loaded.
		const ultragoalCopy = surface(report, "skill").items.find(
			item => item.name === "ultragoal" && item.provider !== "bundled" && item.path.startsWith(cwd),
		);
		expect(ultragoalCopy).toMatchObject({ status: "shadowed", reason: "shadowed-by-precedence" });
		const ralplanAlias = surface(report, "skill").items.find(
			item => item.name === "ralplan." && item.provider !== "bundled",
		);
		expect(ralplanAlias).toMatchObject({ status: "shadowed", reason: "shadowed-by-precedence" });
		const bundled = surface(report, "skill").items.filter(
			item => item.provider === "bundled" && item.name === "ultragoal",
		);
		expect(bundled).toHaveLength(1);
		expect(bundled[0]).toMatchObject({ status: "loaded", reason: "loaded" });

		// MCP startup projection agreement: connectable mirrors loadAllMCPConfigs.
		const projectMcp = resolveNativeProjectMcpAutoload(settings, false);
		const projection = await loadAllMCPConfigs(cwd, {
			agentDir: getAgentDir(),
			nativeOnly: true,
			autoloadOnly: true,
			settings,
			confined: false,
			...projectMcp,
		});
		omitUnapprovedProjectStdio(projection.configs, projection.sources, projectMcp.allowProjectStdio);
		const mcps = itemsByName(report, "mcp");
		const fixture = mcps.get("fixture-connectable");
		expect(Object.keys(projection.configs)).toContain("fixture-connectable");
		expect(fixture?.mcp?.connectable).toBe(true);
		expect(fixture?.status).toBe("stored-only");
		expect(fixture?.restartRequired).toBe(true);
		expect(mcps.get("fixture-project-stdio")?.mcp?.connectable).toBe(false);
		expect(mcps.get("fixture-autoload-off")?.mcp?.connectable).toBe(false);
		const foreignAutoloadOff = surface(report, "mcp").items.find(
			item => item.provider === "claude" && item.name === "fixture-autoload-off",
		);
		expect(foreignAutoloadOff?.mcp?.connectable).toBe(false);
		expect(foreignAutoloadOff?.effectiveWinner).toBeUndefined();
		expect(mcps.get("fixture-autoload-off")?.restartRequired).toBe(true);
	});

	it("does not promote a valid MCP duplicate after the selected owner is rejected", async () => {
		const cwd = await makeTempProject();
		const previousAgentDir = getAgentDir();
		const agentDir = path.join(cwd, "user-agent");
		setAgentDir(agentDir);
		try {
			const name = "fixture-invalid-mcp-owner";
			const projectConfigPath = path.join(cwd, ".gjc", "mcp.json");
			const userConfigPath = path.join(agentDir, "mcp.json");
			await writeJson(projectConfigPath, {
				mcpServers: { [name]: { enabled: true } },
			});
			await writeJson(userConfigPath, {
				mcpServers: { [name]: { command: "true", enabled: true } },
			});
			await writeJson(path.join(cwd, ".claude", "mcp.json"), {
				mcpServers: { [name]: { command: "foreign-server", enabled: true } },
			});

			const startup = await loadAllMCPConfigs(cwd);
			expect(startup.configs).not.toHaveProperty(name);

			const report = await runCustomizeDoctor(cwd, Settings.isolated({}));
			const namedItems = surface(report, "mcp").items.filter(item => item.name === name);
			const rejectedOwner = namedItems.find(item => item.path === projectConfigPath);
			const shadowedDuplicate = namedItems.find(item => item.path === userConfigPath);
			const foreignItem = namedItems.find(item => item.provider === "claude");

			expect(namedItems.filter(item => item.status === "rejected")).toHaveLength(1);
			expect(rejectedOwner).toMatchObject({ status: "rejected", reason: "invalid-config", severity: "warning" });
			expect(shadowedDuplicate).toMatchObject({
				status: "shadowed",
				reason: "shadowed-by-precedence",
				severity: "info",
			});
			expect(shadowedDuplicate?.mcp).toBeUndefined();
			expect(shadowedDuplicate?.precedence.shadowedBy).toBeUndefined();
			expect(shadowedDuplicate?.effectiveWinner).toBeUndefined();
			expect(shadowedDuplicate?.detail).not.toMatch(/effective item|takes precedence|wins to/i);
			expect(foreignItem).toMatchObject({
				provider: "claude",
				status: "ignored",
				reason: "source-ignored",
				severity: "info",
			});
			expect(foreignItem?.mcp).toMatchObject({ connectable: false });
			expect(foreignItem?.precedence.shadowedBy).toBeUndefined();
			expect(foreignItem?.effectiveWinner).toBeUndefined();
			expect(foreignItem?.detail).not.toMatch(/effective item|takes precedence|wins to/i);
		} finally {
			setAgentDir(previousAgentDir);
		}
	});

	it("keeps foreign MCP candidates non-connectable beside a native owner", async () => {
		const cwd = await makeTempProject();
		const name = "fixture-native-foreign-mcp-collision";
		await writeJson(path.join(cwd, ".gjc", "mcp.json"), {
			mcpServers: { [name]: { command: "true", enabled: true } },
		});
		await writeJson(path.join(cwd, ".claude", "mcp.json"), {
			mcpServers: { [name]: { command: "foreign", enabled: true } },
		});

		const report = await runCustomizeDoctor(cwd, Settings.isolated({}));
		const sameName = surface(report, "mcp").items.filter(item => item.name === name);
		const nativeItem = sameName.find(item => item.provider === "native");
		const foreignItem = sameName.find(item => item.provider === "claude");
		expect(nativeItem).toMatchObject({ status: "stored-only", mcp: { connectable: false } });
		expect(foreignItem).toMatchObject({ status: "ignored", reason: "source-ignored", mcp: { connectable: false } });
		expect(foreignItem?.effectiveWinner).toBeUndefined();
		expect(foreignItem?.precedence.shadowedBy).toBeUndefined();
	});

	it("keeps a user autoload-off MCP non-connectable beside its foreign duplicate", async () => {
		const cwd = await makeTempProject();
		const previousAgentDir = getAgentDir();
		const agentDir = path.join(cwd, "user-agent");
		setAgentDir(agentDir);
		try {
			const name = "fixture-user-autoload-off";
			await writeJson(path.join(agentDir, "mcp.json"), {
				mcpServers: { [name]: { command: "true", autoload: false } },
			});
			await writeJson(path.join(cwd, ".claude", "mcp.json"), {
				mcpServers: { [name]: { command: "foreign", enabled: true } },
			});

			const report = await runCustomizeDoctor(cwd, Settings.isolated({}));
			const items = surface(report, "mcp").items.filter(item => item.name === name);
			const userItem = items.find(item => item.provider === "native" && item.scope === "user");
			const foreignItem = items.find(item => item.provider === "claude");
			expect(userItem?.mcp?.connectable).toBe(false);
			expect(userItem?.detail).toContain("autoload");
			expect(foreignItem?.mcp?.connectable).toBe(false);
			expect(foreignItem?.effectiveWinner).toBeUndefined();
		} finally {
			setAgentDir(previousAgentDir);
		}
	});

	it("disabledProviders does not override skill startup precedence", async () => {
		const cwd = await makeTempProject();
		// Skills startup ignores disabledProviders: native remains the selected
		// owner, while the direct foreign convention remains import-only.
		await makeSkill(path.join(cwd, ".gjc", "skills"), "fixture-collision", "Native project skill");
		await makeSkill(path.join(cwd, ".agent", "skills"), "fixture-collision", "Agent project skill");

		const settings = Settings.isolated({
			"skills.enabled": true,
			disabledProviders: ["native"],
		});

		const startup = await loadSkills({
			...settings.getGroup("skills"),
			cwd,
			disabledExtensions: settings.get("disabledExtensions"),
		});
		const startupSkill = startup.skills.find(skill => skill.name === "fixture-collision");
		const report = await runCustomizeDoctor(cwd, settings);
		const items = surface(report, "skill").items.filter(i => i.name === "fixture-collision");
		const nativeItem = items.find(i => i.provider === "native");
		const agentItem = items.find(i => i.provider === "agents");
		expect(startupSkill?._source?.provider).toBe("native");
		expect(nativeItem).toMatchObject({ status: "loaded", reason: "loaded", severity: "info" });
		expect(agentItem).toMatchObject({ status: "ignored", reason: "source-ignored", severity: "info" });
		expect(agentItem?.precedence.shadowedBy).toBeUndefined();

		const bothDisabledReport = await runCustomizeDoctor(
			cwd,
			Settings.isolated({ "skills.enabled": true, disabledProviders: ["native", "agents"] }),
		);
		const bothDisabledItems = surface(bothDisabledReport, "skill").items.filter(i => i.name === "fixture-collision");
		const stillLoadedNative = bothDisabledItems.find(i => i.provider === "native");
		const stillIgnoredAgent = bothDisabledItems.find(i => i.provider === "agents");
		expect(stillLoadedNative).toMatchObject({ status: "loaded", reason: "loaded", severity: "info" });
		expect(stillIgnoredAgent).toMatchObject({
			status: "ignored",
			reason: "source-ignored",
			severity: "info",
		});
		expect(stillIgnoredAgent?.precedence.shadowedBy).toBeUndefined();
	});

	it("uses the shared custom-root selector and reports roots skipped by the directory limit", async () => {
		const cwd = await makeTempProject();
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-customize-doctor-custom-limit-"));
		tempDirs.push(root);
		const customDirs: string[] = [];
		for (let index = 0; index < SKILL_CUSTOM_DIRECTORY_LIMIT + 2; index++) {
			const dir = path.join(root, `custom-${index}`);
			customDirs.push(dir);
			await makeSkill(dir, `doctor-custom-${index}`, "Custom directory skill");
		}
		const settings = Settings.isolated({
			"skills.enabled": true,
			"skills.customDirectories": customDirs,
		});

		const report = await runCustomizeDoctor(cwd, settings);
		const skillSurface = surface(report, "skill");

		expect(skillSurface.warnings).toEqual(
			expect.arrayContaining([
				expect.stringContaining(`beyond the ${SKILL_CUSTOM_DIRECTORY_LIMIT} directory limit`),
			]),
		);
		const customItems = skillSurface.items.filter(item => item.name.startsWith("doctor-custom-"));
		expect(customItems).toHaveLength(SKILL_CUSTOM_DIRECTORY_LIMIT);
		expect(customItems.every(item => item.status === "loaded")).toBe(true);
		expect(customItems.map(item => item.name)).not.toContain(`doctor-custom-${SKILL_CUSTOM_DIRECTORY_LIMIT}`);
	});

	it("custom-directory skill collision reports shadowed-by-precedence, not double-loaded (bug B)", async () => {
		const cwd = await makeTempProject();
		// A native skill owns the name first.
		await makeSkill(path.join(cwd, ".gjc", "skills"), "fixture-custom-collision", "Native project skill");
		// A custom directory has a skill of the same name.
		const customDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-custom-skills-"));
		tempDirs.push(customDir);
		await makeSkill(customDir, "fixture-custom-collision", "Custom directory skill");

		const settings = Settings.isolated({
			"skills.enabled": true,
			"skills.customDirectories": [customDir],
		});

		const report = await runCustomizeDoctor(cwd, settings);
		const items = surface(report, "skill").items.filter(i => i.name === "fixture-custom-collision");

		// Exactly one item should be "loaded" (the native one). The custom-
		// directory copy must report shadowed-by-precedence, not a second
		// "loaded" item.
		const loadedItems = items.filter(i => i.status === "loaded");
		expect(loadedItems).toHaveLength(1);
		expect(loadedItems[0]).toMatchObject({ provider: "native", convention: "gjc" });

		const customItem = items.find(i => i.provider === "custom");
		expect(customItem).toMatchObject({
			status: "shadowed",
			reason: "shadowed-by-precedence",
			severity: "info",
		});
		expect(customItem?.precedence?.shadowedBy).toMatchObject({
			name: "fixture-custom-collision",
			provider: "native",
			scope: "project",
		});
		const text = renderCustomizeDoctorText(report);
		expect(text).toContain("fixture-custom-collision  [shadowed/info]");
		expect(text).toContain("shadowed by fixture-custom-collision from native/project");

		// Startup agreement: loadSkills only keeps the native copy.
		const startup = await loadSkills({
			...settings.getGroup("skills"),
			cwd,
			disabledExtensions: settings.get("disabledExtensions"),
		});
		const startupSkills = startup.skills.filter(s => s.name === "fixture-custom-collision");
		expect(startupSkills).toHaveLength(1);
		expect(startupSkills[0]?.source).toContain("native");
	});

	it("reports refused custom-directory skills with the install-loader refusal reason", async () => {
		const cwd = await makeTempProject();
		const customDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-customize-doctor-refused-"));
		tempDirs.push(customDir);
		const skillDir = path.join(customDir, "marked-skill");
		await fs.mkdir(skillDir, { recursive: true });
		await Bun.write(
			path.join(skillDir, "SKILL.md"),
			"---\nname: marked-skill\ndescription: Marked skill\nAction-Required: Run the installer\n---\n\n# Body\n",
		);
		const settings = Settings.isolated({
			"skills.enabled": true,
			"skills.customDirectories": [customDir],
		});

		const report = await runCustomizeDoctor(cwd, settings);
		const refused = surface(report, "skill").items.find(item => item.name === "marked-skill");

		expect(refused).toMatchObject({
			provider: "custom",
			status: "rejected",
			reason: "policy-blocked",
		});
		expect(refused?.detail).toContain("Action-Required install instruction");
		expect(refused?.remediation.join(" ")).toContain("skills.refuseInstallLoaders");

		const startup = await loadSkills({
			...settings.getGroup("skills"),
			cwd,
			disabledExtensions: settings.get("disabledExtensions"),
			customDirectories: [customDir],
		});
		expect(startup.skills.map(skill => skill.name)).not.toContain("marked-skill");
		expect(startup.refusals).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: "marked-skill",
					code: "install-loader-action-required",
					provider: "custom",
				}),
			]),
		);
	});

	it("shares the install-loader scan budget across custom roots instead of reporting stored-only", async () => {
		const cwd = await makeTempProject();
		const customRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-customize-doctor-budget-"));
		tempDirs.push(customRoot);
		const fileBytes = 2 * 1024 * 1024;
		const customCount = SKILL_LOADER_SCAN_AGGREGATE_MAX_BYTES / fileBytes + 1;
		const payload = "x".repeat(fileBytes);
		const customDirs: string[] = [];
		for (let index = 0; index < customCount; index++) {
			const dir = path.join(customRoot, `custom-${index}`);
			customDirs.push(dir);
			const name = `shared-budget-${index}`;
			await makeSkill(dir, name, "Shared budget skill");
			await Bun.write(path.join(dir, name, "payload.js"), payload);
		}
		const settings = Settings.isolated({
			"skills.enabled": true,
			"skills.customDirectories": customDirs,
		});

		const report = await runCustomizeDoctor(cwd, settings);
		const customItems = surface(report, "skill").items.filter(item => item.name.startsWith("shared-budget-"));

		expect(customItems).toHaveLength(customCount);
		expect(customItems.some(item => item.status === "stored-only")).toBe(false);
		const refused = customItems.filter(item => item.status === "rejected");
		expect(refused.length).toBeGreaterThanOrEqual(1);
		expect(refused.some(item => item.detail.includes("aggregate byte limit"))).toBe(true);
	});
});
