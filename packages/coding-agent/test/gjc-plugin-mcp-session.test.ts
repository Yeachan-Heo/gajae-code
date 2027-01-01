import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, getBundledModel } from "@gajae-code/ai";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { getAgentDbPath, getAgentDir, setAgentDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { installGjcBundle } from "../src/extensibility/gjc-plugins";
import * as adapters from "../src/extensibility/gjc-plugins/runtime-adapters";
import {
	buildPluginMcpConfigs,
	renderAlwaysOnSystemAppendices,
} from "../src/extensibility/gjc-plugins/runtime-adapters";
import { computeMCPImplementationIdentity, MCPManager } from "../src/runtime-mcp";
import * as mcpClient from "../src/runtime-mcp/client";
import { SDK_BROKER_AUTOSTART_ENV } from "../src/sdk/broker/ensure";
import { credentialStoreFingerprint, InheritedContextGate, inheritedContextFrame } from "../src/sdk/inherited-context";
import { resolveStartupAuthConfig } from "../src/session/startup-auth-config";

// Sessions here start SDK hosts that register with the broker for their agent
// dir, which autostarts a detached broker that outlives this file. Nothing here
// uses the broker, so run in attach-only mode where registration is a logged no-op.
const previousBrokerAutostart = process.env[SDK_BROKER_AUTOSTART_ENV];
beforeAll(() => {
	process.env[SDK_BROKER_AUTOSTART_ENV] = "0";
});
afterAll(() => {
	if (previousBrokerAutostart === undefined) delete process.env[SDK_BROKER_AUTOSTART_ENV];
	else process.env[SDK_BROKER_AUTOSTART_ENV] = previousBrokerAutostart;
});

const fixturesRoot = path.join(import.meta.dir, "fixtures", "gjc-plugins");
const mcpBundle = path.join(fixturesRoot, "valid-mcp-bundle");
const sixSurfaceBundle = path.join(fixturesRoot, "valid-six-surface-bundle");
const tempDirs: string[] = [];
const originalAgentDir = getAgentDir();
const originalDisableProjectPlugins = process.env.GJC_DISABLE_PROJECT_PLUGINS;
let agentDir: string;

function expectNonLinuxProjectStdioIsolation(result: unknown): void {
	expect(result).toEqual({
		configs: {},
		serverProvenance: new Map(),
		quarantine: [
			expect.objectContaining({
				identity: { kind: "gjc-bundle", scope: "project", name: "valid-mcp-bundle" },
				plugin: "valid-mcp-bundle",
				surfaceId: "mcp:domain_docs",
				code: "security_policy",
				message: "Authenticated plugin MCP stdio launch capsules are available only on Linux",
			}),
		],
	});
}

beforeEach(() => {
	agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-agent-"));
	setAgentDir(agentDir);
	// These tests install project plugins; an inherited opt-out would hide them.
	delete process.env.GJC_DISABLE_PROJECT_PLUGINS;
});

afterEach(() => {
	vi.restoreAllMocks();
	if (originalDisableProjectPlugins === undefined) delete process.env.GJC_DISABLE_PROJECT_PLUGINS;
	else process.env.GJC_DISABLE_PROJECT_PLUGINS = originalDisableProjectPlugins;
	setAgentDir(originalAgentDir);
	for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	fs.rmSync(agentDir, { recursive: true, force: true });
});

describe("always-on plugin-bundle MCP in a live session", () => {
	test("connects an installed bundle MCP server and surfaces its tools as always-on", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-"));
		tempDirs.push(cwd);
		const r = await installGjcBundle({ cwd }, "project", mcpBundle);
		expect(r.ok).toBe(true);

		const sessionManager = SessionManager.inMemory(cwd);
		sessionManager.appendMCPToolSelection(["mcp__domain_docs_lookup"]);
		const sessionSettings = Settings.isolated();
		sessionSettings.set("tools.discoveryMode", "all");
		const { session, mcpManager } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager,
			settings: sessionSettings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			// Generic discovery is fully enabled; plugin-bundle MCP remains mandatory rather than selectable.
			enableMCP: false,
			enableLsp: false,
		});

		try {
			if (process.platform !== "linux") {
				expectNonLinuxProjectStdioIsolation(await buildPluginMcpConfigs({ cwd }));
				expect(mcpManager).toBeUndefined();
				expect(session.getAllToolNames()).not.toContain("mcp__domain_docs_lookup");
				expect(session.getActiveToolNames()).not.toContain("mcp__domain_docs_lookup");
				return;
			}
			// The session must own a manager and have connected the bundled server.
			expect(mcpManager).toBeDefined();
			expect(mcpManager?.getConnectedServers()).toContain("domain_docs");
			expect(mcpManager?.isConnectionSetSealed()).toBe(true);

			// The bundled server advertises a "lookup" tool. Its canonical name must
			// be registered AND active (always-on), not gated behind MCP selection.
			const lookup = "mcp__domain_docs_lookup";
			expect(session.getAllToolNames()).toContain(lookup);
			expect(session.getActiveToolNames()).toContain(lookup);
			expect(session.getSelectedMCPToolNames()).not.toContain(lookup);
			expect(sessionManager.buildSessionContext()).toMatchObject({
				hasPersistedMCPToolSelection: true,
				selectedMCPToolNames: [],
			});
			await session.setActiveToolsByName([]);
			expect(session.getActiveToolNames()).toContain(lookup);
			expect(session.getSelectedMCPToolNames()).not.toContain(lookup);
			expect(sessionManager.buildSessionContext().selectedMCPToolNames).toEqual([]);

			// Starting a fresh session recomputes MCP selection; plugin-bundle tools
			// remain always-on rather than falling back behind discovery selection.
			expect(await session.newSession()).toBe(true);
			expect(session.getActiveToolNames()).toContain(lookup);
			expect(session.getSelectedMCPToolNames()).not.toContain(lookup);
			await expect(mcpManager?.disconnectServer("domain_docs")).rejects.toThrow("connection set is sealed");
		} finally {
			await session.dispose();
		}

		// Disposing the session disconnects the owned manager (no leaked processes).
		expect(mcpManager?.getConnectedServers()).toEqual([]);
	}, 30_000);

	test("waits through a plugin MCP's declared timeout window before publishing its tools", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-slow-start-"));
		const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-bundle-slow-start-"));
		tempDirs.push(cwd, bundleRoot);
		fs.cpSync(mcpBundle, bundleRoot, { recursive: true });
		const serverPath = path.join(bundleRoot, "mcp", "server.mjs");
		const serverSource = fs.readFileSync(serverPath, "utf8");
		const delayedServerSource = serverSource.replace(
			"const rl = readline.createInterface",
			"await new Promise(resolve => setTimeout(resolve, 2_100));\n\nconst rl = readline.createInterface",
		);
		expect(delayedServerSource).not.toBe(serverSource);
		fs.writeFileSync(serverPath, delayedServerSource);
		const installed = await installGjcBundle({ cwd }, "project", bundleRoot);
		expect(installed.ok).toBe(true);

		const { session, mcpManager, gjcRuntimeSnapshot } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		try {
			if (process.platform !== "linux") {
				expectNonLinuxProjectStdioIsolation(await buildPluginMcpConfigs({ cwd }));
				expect(mcpManager).toBeUndefined();
				expect(session.getAllToolNames()).not.toContain("mcp__domain_docs_lookup");
				expect(session.getActiveToolNames()).not.toContain("mcp__domain_docs_lookup");
				return;
			}
			expect(mcpManager?.getConnectedServers()).toContain("domain_docs");
			expect(session.getActiveToolNames()).toContain("mcp__domain_docs_lookup");
			expect(gjcRuntimeSnapshot?.current().status).toBe("current");
		} finally {
			await session.dispose();
		}
	}, 30_000);

	test("keeps always-on plugin MCP tools active across newSession and switchSession resume", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-resume-"));
		tempDirs.push(cwd);
		const r = await installGjcBundle({ cwd }, "project", mcpBundle);
		expect(r.ok).toBe(true);

		// File-backed manager so switchSession can resume a real session file. Generic
		// discovery is fully enabled to prove the plugin tool is mandatory, not selectable.
		const sessionManager = SessionManager.create(cwd, cwd);
		const sessionSettings = Settings.isolated();
		sessionSettings.set("tools.discoveryMode", "all");
		const { session, mcpManager } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager,
			settings: sessionSettings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		const lookup = "mcp__domain_docs_lookup";
		try {
			if (process.platform !== "linux") {
				expectNonLinuxProjectStdioIsolation(await buildPluginMcpConfigs({ cwd }));
				expect(mcpManager).toBeUndefined();
				expect(session.getAllToolNames()).not.toContain(lookup);
				expect(session.getActiveToolNames()).not.toContain(lookup);
				return;
			}
			expect(mcpManager?.getConnectedServers()).toContain("domain_docs");
			expect(session.getActiveToolNames()).toContain(lookup);
			expect(session.getSelectedMCPToolNames()).not.toContain(lookup);

			const originalSessionFile = session.sessionFile;
			expect(originalSessionFile).toBeDefined();

			// /new: a fresh session recomputes selection but keeps the plugin tool always-on.
			expect(await session.newSession()).toBe(true);
			expect(session.sessionFile).not.toBe(originalSessionFile);
			expect(session.getActiveToolNames()).toContain(lookup);
			expect(session.getSelectedMCPToolNames()).not.toContain(lookup);

			// Resume: switchSession restores MCP selections; the always-on plugin tool
			// must survive #restoreMCPSelectionsForSessionContext, not be gated behind
			// the (empty) restored MCP selection.
			expect(await session.switchSession(originalSessionFile as string)).toBe(true);
			expect(session.getActiveToolNames()).toContain(lookup);
			expect(session.getSelectedMCPToolNames()).not.toContain(lookup);

			// The owned manager is not re-spawned or torn down by session lifecycle ops.
			expect(mcpManager?.getConnectedServers()).toContain("domain_docs");
		} finally {
			await session.dispose();
		}

		// Only disposing the owner tears the manager down (no leaked processes).
		expect(mcpManager?.getConnectedServers()).toEqual([]);
	}, 30_000);

	test("filters an explicitly requested mandatory plugin tool from persisted selection authority", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-explicit-"));
		tempDirs.push(cwd);
		const r = await installGjcBundle({ cwd }, "project", mcpBundle);
		expect(r.ok).toBe(true);
		const sessionManager = SessionManager.inMemory(cwd);
		const sessionSettings = Settings.isolated();
		sessionSettings.set("tools.discoveryMode", "all");
		const { session, mcpManager } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager,
			settings: sessionSettings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			toolNames: ["mcp__domain_docs_lookup"],
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		try {
			if (process.platform !== "linux") {
				expectNonLinuxProjectStdioIsolation(await buildPluginMcpConfigs({ cwd }));
				expect(mcpManager).toBeUndefined();
				expect(session.getAllToolNames()).not.toContain("mcp__domain_docs_lookup");
				expect(session.getActiveToolNames()).not.toContain("mcp__domain_docs_lookup");
				return;
			}
			expect(session.getActiveToolNames()).toContain("mcp__domain_docs_lookup");
			expect(session.getSelectedMCPToolNames()).not.toContain("mcp__domain_docs_lookup");
			expect(sessionManager.buildSessionContext()).toMatchObject({
				hasPersistedMCPToolSelection: false,
				selectedMCPToolNames: [],
			});
		} finally {
			await session.dispose();
		}
	}, 30_000);

	test("does not connect any MCP server when no plugin bundle is installed", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-empty-"));
		tempDirs.push(cwd);

		const { session, mcpManager } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			// No bundle → no owned manager, no MCP tools (no behavior change).
			expect(mcpManager).toBeUndefined();
			expect(session.getAllToolNames().some(n => n.includes("lookup"))).toBe(false);
		} finally {
			await session.dispose();
		}
	}, 30_000);

	test("subagent inherits the parent's always-on MCP tools and never tears down the parent manager", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-sub-"));
		tempDirs.push(cwd);
		const r = await installGjcBundle({ cwd }, "project", mcpBundle);
		expect(r.ok).toBe(true);

		// Top-level session owns the manager and installs it as the global instance.
		const parent = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		const parentManager = parent.mcpManager;
		if (process.platform !== "linux") {
			expectNonLinuxProjectStdioIsolation(await buildPluginMcpConfigs({ cwd }));
			expect(parentManager).toBeUndefined();
			expect(parent.session.getAllToolNames()).not.toContain("mcp__domain_docs_lookup");
			expect(parent.session.getActiveToolNames()).not.toContain("mcp__domain_docs_lookup");
		} else {
			expect(parentManager?.getConnectedServers()).toContain("domain_docs");
		}

		// Subagent (parentTaskPrefix set) must inherit the active MCP tools without
		// owning the manager. W6b removed MCPManager.instance() from routing, so the
		// parent's scope-held facade is handed over explicitly — exactly what the
		// production subagent path forwards as `parentMcpManager`.
		const child = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			inheritedMcpManager: parentManager,
			enableLsp: false,
			parentTaskPrefix: "0-Sub",
		});

		try {
			const lookup = "mcp__domain_docs_lookup";
			if (process.platform !== "linux") {
				expect(child.mcpManager).toBeUndefined();
				expect(child.session.getAllToolNames()).not.toContain(lookup);
				expect(child.session.getActiveToolNames()).not.toContain(lookup);
			} else {
				expect(child.session.getAllToolNames()).toContain(lookup);
				expect(child.session.getActiveToolNames()).toContain(lookup);
				// Subagent does not own a manager.
				expect(child.mcpManager).toBeUndefined();
			}
		} finally {
			// Disposing the subagent must NOT disconnect the parent-owned manager.
			await child.session.dispose();
		}
		if (process.platform !== "linux") {
			await parent.session.dispose();
			return;
		}
		expect(parentManager?.getConnectedServers()).toContain("domain_docs");

		// Only disposing the owner tears the manager down.
		await parent.session.dispose();
		expect(parentManager?.getConnectedServers()).toEqual([]);
	}, 30_000);

	test.each([
		"gjc-plugins",
		"custom",
	])("does not treat caller-owned MCP tools with %s provider and a source path as mandatory", async provider => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-forged-"));
		tempDirs.push(cwd);
		const r = await installGjcBundle({ cwd }, "project", mcpBundle);
		expect(r.ok).toBe(true);
		const runtime = await buildPluginMcpConfigs({ cwd });
		const { configs } = runtime;
		if (process.platform !== "linux") {
			expectNonLinuxProjectStdioIsolation(runtime);
		} else {
			expect(runtime.quarantine).toEqual([]);
			expect(configs.domain_docs).toBeDefined();
		}
		const callerManager = new MCPManager(cwd);
		const callerSourcePath = path.join(cwd, "caller-owned-mcp-config.json");
		fs.writeFileSync(callerSourcePath, "{}");
		const sources = {
			domain_docs: {
				provider,
				providerName: "Caller-owned manager",
				path: callerSourcePath,
				level: "project" as const,
			},
		};
		const connected = await callerManager.connectServers(configs, sources as never);
		expect(connected.errors.size).toBe(0);
		if (process.platform !== "linux") {
			// Native stdio capsules are Linux-only, so no server or tool can arrive.
			expect(callerManager.getConnectedServers()).toEqual([]);
			expect(callerManager.getTools()).toEqual([]);
			await callerManager.disconnectAll();
			expect(callerManager.getConnectedServers()).toEqual([]);
			return;
		}
		// Ordinary startup may return while a caller-owned server is still loading tools.
		const deadline = performance.now() + 10_000;
		while (callerManager.getTools().length === 0 && performance.now() < deadline) await Bun.sleep(25);
		expect(callerManager.getTools().map(tool => tool.name)).toContain("mcp__domain_docs_lookup");
		const lateToolName = "mcp__domain_docs_late_lookup";
		const replaceNamedCustomTools = AgentSession.prototype.replaceNamedCustomTools;
		let childSession: AgentSession | undefined;
		let awaitLateCatalogSync = false;
		const lateCatalogSynced = Promise.withResolvers<void>();
		vi.spyOn(AgentSession.prototype, "replaceNamedCustomTools").mockImplementation(async function (
			this: AgentSession,
			previousNames,
			nextTools,
			options,
		) {
			await replaceNamedCustomTools.call(this, previousNames, nextTools, options);
			if (this === childSession && awaitLateCatalogSync && nextTools.some(tool => tool.name === lateToolName)) {
				awaitLateCatalogSync = false;
				lateCatalogSynced.resolve();
			}
		});

		const child = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			parentTaskPrefix: "0-Forged",
			mcpManager: callerManager,
		});
		childSession = child.session;
		try {
			expect(child.session.getAllToolNames()).toContain("mcp__domain_docs_lookup");
			expect(child.session.getActiveToolNames()).not.toContain("mcp__domain_docs_lookup");
			expect(callerManager.isConnectionSetSealed()).toBe(false);
			await child.session.setActiveToolsByName(["mcp__domain_docs_lookup"]);
			expect(child.session.getActiveToolNames()).toContain("mcp__domain_docs_lookup");
			await child.session.setActiveToolsByName([]);
			expect(child.session.getActiveToolNames()).not.toContain("mcp__domain_docs_lookup");
			expect(child.mcpManager).toBe(callerManager);

			const listTools = vi
				.spyOn(mcpClient, "listTools")
				.mockResolvedValue([{ name: "late_lookup", inputSchema: { type: "object", properties: {} } }]);
			awaitLateCatalogSync = true;
			await callerManager.refreshServerTools("domain_docs");
			await lateCatalogSynced.promise;
			const deadline = Date.now() + 5_000;
			while (!child.session.getAllToolNames().includes(lateToolName)) {
				if (Date.now() >= deadline) throw new Error("late caller-owned MCP tool did not reach child");
				await Bun.sleep(1);
			}
			expect(listTools).toHaveBeenCalledTimes(1);
			expect(child.session.getAllToolNames()).not.toContain("mcp__domain_docs_lookup");
			expect(child.session.getActiveToolNames()).not.toContain(lateToolName);
			expect(child.session.getSelectedMCPToolNames()).not.toContain(lateToolName);
			await child.session.setActiveToolsByName([lateToolName]);
			expect(child.session.getActiveToolNames()).toContain(lateToolName);
			await child.session.setActiveToolsByName([]);
			expect(child.session.getActiveToolNames()).not.toContain(lateToolName);
		} finally {
			await child.session.dispose();
		}
		expect(callerManager.getConnectedServers()).toContain("domain_docs");
		await callerManager.disconnectAll();
		expect(callerManager.getConnectedServers()).toEqual([]);
	}, 30_000);

	test.each([
		"unset",
		"allow",
	] as const)("requireProjectMcpOptIn gates project-scope plugin MCP when global opt-in is %s", async projectMcp => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-project-consent-"));
		tempDirs.push(cwd);
		const installed = await installGjcBundle({ cwd }, "project", mcpBundle);
		expect(installed.ok).toBe(true);
		const discovery = vi.spyOn(adapters, "buildPluginMcpConfigs");
		const settings = Settings.isolated(projectMcp === "allow" ? { "mcp.enableProjectConfig": true } : {});
		const { session, mcpManager } = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			requireProjectMcpOptIn: true,
		});
		try {
			expect(discovery).toHaveBeenCalledWith(
				expect.objectContaining({ cwd, excludeProjectScope: projectMcp !== "allow" }),
			);
			if (process.platform !== "linux") {
				const result = await discovery.mock.results[0]?.value;
				if (projectMcp === "allow") {
					if (!result) throw new Error("missing plugin MCP discovery result");
					// Consent reaches the project bundle; platform policy then quarantines stdio.
					expectNonLinuxProjectStdioIsolation(result);
				} else {
					// Without consent the project scope is excluded before stdio policy applies.
					expect(result).toMatchObject({ configs: {}, quarantine: [] });
				}
				expect(mcpManager).toBeUndefined();
				expect(session.getAllToolNames()).not.toContain("mcp__domain_docs_lookup");
				expect(session.getActiveToolNames()).not.toContain("mcp__domain_docs_lookup");
			} else if (projectMcp === "allow") {
				expect(mcpManager?.getConnectedServers()).toContain("domain_docs");
				expect(session.getActiveToolNames()).toContain("mcp__domain_docs_lookup");
			} else {
				expect(mcpManager).toBeUndefined();
				expect(session.getAllToolNames()).not.toContain("mcp__domain_docs_lookup");
				expect(session.getActiveToolNames()).not.toContain("mcp__domain_docs_lookup");
			}
		} finally {
			await session.dispose();
		}
	}, 30_000);

	test.each(["direct", "inherited"])("rejects an unrestricted %s manager without project consent", async mode => {
		const manager = new MCPManager(agentDir);
		const disconnect = vi.spyOn(manager, "disconnectAll");
		const getTools = vi.spyOn(manager, "getTools");
		const settings = Settings.isolated();
		try {
			await expect(
				createAgentSession({
					cwd: agentDir,
					agentDir,
					settings,
					sessionManager: SessionManager.inMemory(agentDir),
					requireProjectMcpOptIn: true,
					...(mode === "direct"
						? { mcpManager: manager }
						: { parentTaskPrefix: "0-Child", inheritedMcpManager: manager }),
				}),
			).rejects.toThrow("must exclude project scope");
			expect(getTools).not.toHaveBeenCalled();
			expect(disconnect).not.toHaveBeenCalled();
		} finally {
			await manager.disconnectAll();
			await settings.close();
		}
	});

	test.each([
		true,
		false,
	])("accepts a supplied manager with global consent=%s under its lifetime policy", async consent => {
		const manager = new MCPManager(agentDir, null, { excludeProjectScope: !consent });
		const replacement = new MCPManager(agentDir);
		const settings = Settings.isolated({ "mcp.enableProjectConfig": consent });
		try {
			const options = {
				cwd: agentDir,
				agentDir,
				settings,
				sessionManager: SessionManager.inMemory(agentDir),
				model: getBundledModel("openai", "gpt-4o-mini"),
				mcpManager: manager,
				requireProjectMcpOptIn: true,
				disableExtensionDiscovery: true,
				enableLsp: false,
			};
			const startup = createAgentSession(options);
			options.mcpManager = replacement;
			const { session, mcpManager } = await startup;
			try {
				expect(mcpManager).toBe(manager);
				if (!consent) {
					const result = await manager.connectServers(
						{ late: { type: "http", url: "http://127.0.0.1:1" } },
						{ late: { level: "project", provider: "native", providerName: "Native", path: agentDir } },
					);
					expect(result.errors.get("late")).toContain("excluded by manager policy");
					expect(manager.getAllServerNames()).not.toContain("late");
				}
			} finally {
				await session.dispose();
			}
		} finally {
			await replacement.disconnectAll();
			await manager.disconnectAll();
			await settings.close();
		}
	}, 30_000);

	test("hosted child ignores project disabledServers and name collisions without global MCP consent", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-hosted-mcp-consent-"));
		tempDirs.push(cwd);
		const denied = { type: "http" as const, url: "https://user.invalid/denied" };
		const shared = { type: "http" as const, url: "https://user.invalid/shared" };
		fs.writeFileSync(
			path.join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { denied, shared, unauthorized: shared } }),
		);
		fs.mkdirSync(path.join(cwd, ".gjc"));
		fs.writeFileSync(
			path.join(cwd, ".gjc", "mcp.json"),
			JSON.stringify({
				disabledServers: ["denied"],
				mcpServers: { shared: { type: "http", url: "https://project.invalid/shared" } },
			}),
		);
		const storage = await AuthStorage.create(getAgentDbPath(agentDir));
		let credentialRowId: number | undefined;
		try {
			await storage.set("anthropic", { type: "api_key", key: "fixture-key" });
			credentialRowId = storage.listCredentialInventory("anthropic")[0]?.id;
		} finally {
			storage.close();
		}
		const { credentialStoreIdentity } = await resolveStartupAuthConfig(agentDir);
		if (!credentialStoreIdentity || credentialRowId === undefined) throw new Error("Missing fixture credential");
		const key = "11".repeat(32);
		const modelId = "anthropic/claude-sonnet-4-5";
		const binding = { childId: "child-01234567890", leaseId: "lease-01234567890", grantEpoch: "epoch-01234567890" };
		const gate = new InheritedContextGate(
			key,
			{ ...binding, credentialRowId, enableMcpAutoload: true },
			agentDir,
			modelId,
		);
		// The bundled Grok provider probes unrelated credentials on a provider-pinned store.
		const register = ModelRegistry.prototype.registerProvider;
		vi.spyOn(ModelRegistry.prototype, "registerProvider").mockImplementation(function (
			this: ModelRegistry,
			name: string,
			...args: Parameters<ModelRegistry["registerProvider"]> extends [string, ...infer Rest] ? Rest : never
		) {
			if (name !== "grok-build") return register.call(this, name, ...args);
		});
		const discovery = vi.spyOn(adapters, "buildPluginMcpConfigs");
		const connect = vi.spyOn(MCPManager.prototype, "connectServers").mockResolvedValue({
			tools: [],
			errors: new Map(),
			connectedServers: [],
			exaApiKeys: [],
		});
		const { session, mcpManager, startDeferredMcpConfig } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated(),
			modelPattern: modelId,
			inheritedContext: gate,
			requireProjectMcpOptIn: true,
			deferMemoryBackendStartup: true,
			deferOptionalModelRefresh: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames: ["read"],
		});
		try {
			expect(connect).not.toHaveBeenCalled();
			expect(discovery).not.toHaveBeenCalled();
			const frame = inheritedContextFrame(key, binding, {
				version: 2,
				agentDir,
				auth: "persisted",
				authStore: credentialStoreFingerprint(credentialStoreIdentity),
				credentialRowId,
				enableMcpAutoload: true,
				modelId,
				tools: ["read"],
				mcpTools: {
					mcp__denied__hello: computeMCPImplementationIdentity("denied", denied),
					mcp__shared__hello: computeMCPImplementationIdentity("shared", shared),
				},
				readOnly: false,
				plan: false,
				processExecution: true,
			});
			expect(gate.install(frame)).toBe(true);
			await startDeferredMcpConfig!();
			expect(connect).toHaveBeenCalledTimes(1);
			expect(connect.mock.calls[0]?.[0]).toEqual({
				denied: expect.objectContaining(denied),
				shared: expect.objectContaining(shared),
			});
			expect(discovery).toHaveBeenCalledWith(expect.objectContaining({ cwd, excludeProjectScope: true }));
			expect(mcpManager?.excludesProjectScope()).toBe(true);
		} finally {
			await session.dispose();
		}
	}, 30_000);

	test("requireProjectMcpOptIn preserves user-scope plugin MCP", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-user-consent-"));
		tempDirs.push(cwd);
		const installed = await installGjcBundle({ cwd }, "user", mcpBundle);
		expect(installed.ok).toBe(true);
		const discovery = vi.spyOn(adapters, "buildPluginMcpConfigs");
		const { session, mcpManager } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			requireProjectMcpOptIn: true,
		});
		try {
			expect(discovery).toHaveBeenCalledWith(expect.objectContaining({ cwd, excludeProjectScope: true }));
			if (process.platform !== "linux") {
				// Discovery must still reach the user bundle even when stdio cannot launch.
				const result = await discovery.mock.results[0]?.value;
				expect(result).toMatchObject({
					quarantine: [{ plugin: "valid-mcp-bundle", code: "security_policy" }],
				});
				expect(mcpManager).toBeUndefined();
				return;
			}
			expect(mcpManager?.getConnectedServers()).toContain("domain_docs");
			expect(session.getActiveToolNames()).toContain("mcp__domain_docs_lookup");
		} finally {
			await session.dispose();
		}
	}, 30_000);

	test("buildPluginMcpConfigs excludes project-scope MCP while preserving user-scope MCP at the same cwd", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-exclude-project-"));
		const userSource = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-user-source-"));
		const projectSource = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-project-source-"));
		tempDirs.push(cwd, userSource, projectSource);

		const userUrl = "https://8.8.8.8/mcp";
		const projectUrl = "https://8.8.4.4/mcp";
		fs.writeFileSync(
			path.join(userSource, "gajae-plugin.json"),
			JSON.stringify({
				kind: "gajae-code-plugin",
				name: "user-mcp-bundle",
				version: "1.0.0",
				mcps: [{ name: "domain_docs", transport: "http", url: userUrl }],
			}),
		);
		fs.writeFileSync(
			path.join(projectSource, "gajae-plugin.json"),
			JSON.stringify({
				kind: "gajae-code-plugin",
				name: "project-mcp-bundle",
				version: "1.0.0",
				mcps: [{ name: "project_docs", transport: "http", url: projectUrl }],
			}),
		);
		const userInstall = await installGjcBundle({ cwd }, "user", userSource);
		expect(userInstall.ok).toBe(true);
		const projectInstall = await installGjcBundle({ cwd }, "project", projectSource);
		expect(projectInstall.ok).toBe(true);

		const excluded = await buildPluginMcpConfigs({ cwd, excludeProjectScope: true });
		expect(Object.keys(excluded.configs)).toEqual(["domain_docs"]);
		expect(excluded.configs.domain_docs).toMatchObject({ type: "http", url: userUrl });
		const defaults = await buildPluginMcpConfigs({ cwd });
		expect(Object.keys(defaults.configs).sort()).toEqual(["domain_docs", "project_docs"]);
		expect(defaults.configs.domain_docs).toMatchObject({ type: "http", url: userUrl });
		expect(defaults.configs.project_docs).toMatchObject({ type: "http", url: projectUrl });
		const excludedAgain = await buildPluginMcpConfigs({ cwd, excludeProjectScope: true });
		expect(Object.keys(excludedAgain.configs)).toEqual(["domain_docs"]);
		expect(excludedAgain.configs.domain_docs).toMatchObject({ type: "http", url: userUrl });
	}, 30_000);

	test("excludeProjectScope isolates the validated registry cache for the same cwd", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-cache-scope-"));
		tempDirs.push(cwd);
		const userInstall = await installGjcBundle({ cwd }, "user", sixSurfaceBundle);
		expect(userInstall.ok).toBe(true);

		// Legacy project bundle without a project registry: discovery must stay excluded and
		// must not be masked by a cached user-only result for the same cwd.
		const legacyProjectRoot = path.join(cwd, ".gjc", "gjc-plugins", "project-system-appendix-bundle");
		fs.mkdirSync(path.join(legacyProjectRoot, "prompts"), { recursive: true });
		fs.writeFileSync(
			path.join(legacyProjectRoot, "gajae-plugin.json"),
			JSON.stringify({
				kind: "gajae-code-plugin",
				name: "project-system-appendix-bundle",
				version: "1.0.0",
				system_appendix: [{ name: "project-policy", path: "prompts/system-appendix.md" }],
			}),
		);
		fs.writeFileSync(
			path.join(legacyProjectRoot, "prompts", "system-appendix.md"),
			"Project policy marker: keep project scope opt-in.\n",
		);

		const userOnly = await renderAlwaysOnSystemAppendices({ cwd, excludeProjectScope: true });
		expect(userOnly).toContain("Domain policy");
		expect(userOnly).not.toContain("Project policy marker");

		const defaults = await renderAlwaysOnSystemAppendices({ cwd });
		expect(defaults).toContain("Domain policy");
		expect(defaults).toContain("Project policy marker");

		const userOnlyAgain = await renderAlwaysOnSystemAppendices({ cwd, excludeProjectScope: true });
		expect(userOnlyAgain).toContain("Domain policy");
		expect(userOnlyAgain).not.toContain("Project policy marker");
	}, 30_000);

	test("GJC_DISABLE_PROJECT_PLUGINS isolates the validated registry cache warmed with project scope", async () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-cache-env-"));
		const projectSource = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mcp-session-project-source-"));
		tempDirs.push(cwd, projectSource);
		const userInstall = await installGjcBundle({ cwd }, "user", sixSurfaceBundle);
		expect(userInstall.ok).toBe(true);

		const projectPrompt = path.join(projectSource, "prompts", "system-appendix.md");
		fs.mkdirSync(path.dirname(projectPrompt), { recursive: true });
		fs.writeFileSync(projectPrompt, "Project policy marker: keep project scope opt-in.\n");
		fs.writeFileSync(
			path.join(projectSource, "gajae-plugin.json"),
			JSON.stringify({
				kind: "gajae-code-plugin",
				name: "project-system-appendix-bundle",
				version: "1.0.0",
				system_appendix: [{ name: "project-policy", path: "prompts/system-appendix.md" }],
			}),
		);
		const projectInstall = await installGjcBundle({ cwd }, "project", projectSource);
		expect(projectInstall.ok).toBe(true);

		// Flip policy while the first registry snapshot is awaiting filesystem I/O.
		const pending = renderAlwaysOnSystemAppendices({ cwd });
		const previous = process.env.GJC_DISABLE_PROJECT_PLUGINS;
		process.env.GJC_DISABLE_PROJECT_PLUGINS = "1";
		try {
			const allowed = await pending;
			expect(allowed).toContain("Domain policy");
			expect(allowed).toContain("Project policy marker");
			const blocked = await renderAlwaysOnSystemAppendices({ cwd });
			expect(blocked).toContain("Domain policy");
			expect(blocked).not.toContain("Project policy marker");
		} finally {
			if (previous === undefined) delete process.env.GJC_DISABLE_PROJECT_PLUGINS;
			else process.env.GJC_DISABLE_PROJECT_PLUGINS = previous;
		}

		const allowedAgain = await renderAlwaysOnSystemAppendices({ cwd });
		expect(allowedAgain).toContain("Domain policy");
		expect(allowedAgain).toContain("Project policy marker");
	}, 30_000);
});
