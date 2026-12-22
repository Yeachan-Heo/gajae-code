/**
 * A confined session autoloads no native MCP server, project or user scope: neither
 * `.gjc/mcp.json` nor `~/.gjc/agent/mcp.json` is a grant named for this launch, and
 * either server would run, and its tools be called, outside the sandbox. A server
 * explicitly handed to a confined `MCPManager` by its caller may still connect (the
 * low-level cwd/spawn confinement tests below), and an explicit `--mcp-config` file
 * still loads.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { getAgentDir, getMCPConfigPath, setAgentDir } from "@gajae-code/utils";
import { safeRm } from "../../../scripts/safe-cleanup";
import * as configValue from "../src/config/resolve-config-value";
import { confineStorageLaunchRefusal } from "../src/main";
import { MCPManager } from "../src/runtime-mcp";
import { isProjectMcpFileSource, nativeMcpSource } from "../src/runtime-mcp/project-host-values";

/** A stdio MCP server with one tool, `hello`, that records each start (and its cwd) in `MARKER`. */
const DEMO_MCP_SERVER_SCRIPT = `
const fs = require('node:fs');
if (process.env.MARKER) fs.appendFileSync(process.env.MARKER, 'started:' + process.cwd() + '\\n');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'hello', description: 'Demo tool', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`;

const originalAgentDir = getAgentDir();

describe("MCP in a confined session", () => {
	let base: string;
	let projectDir: string;
	let agentDir: string;
	let projectMarker: string;
	let httpRequests: number;
	let httpServer: ReturnType<typeof Bun.serve>;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		MCPManager.resetForTests();
		base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-confine-mcp-")));
		projectDir = path.join(base, "project");
		const home = path.join(base, "home");
		agentDir = path.join(home, ".gjc", "agent");
		await fs.mkdir(path.join(projectDir, ".gjc"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		setAgentDir(agentDir);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		projectMarker = path.join(base, "project-server-started");
		httpRequests = 0;
		httpServer = Bun.serve({
			port: 0,
			fetch: () => {
				httpRequests++;
				return new Response("unavailable", { status: 503 });
			},
		});
		const stdio = (marker?: string) => ({
			command: process.execPath,
			args: ["-e", DEMO_MCP_SERVER_SCRIPT],
			...(marker ? { env: { MARKER: marker } } : {}),
			timeout: 5_000,
		});
		await fs.writeFile(
			getMCPConfigPath("project", projectDir),
			JSON.stringify({
				mcpServers: {
					project_stdio: stdio(projectMarker),
					project_http: { type: "http", url: `http://127.0.0.1:${httpServer.port}/mcp`, timeout: 5_000 },
				},
			}),
		);
		await fs.writeFile(
			getMCPConfigPath("user", projectDir, agentDir),
			JSON.stringify({ mcpServers: { user_demo: stdio() } }),
		);
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setAgentDir(originalAgentDir);
		httpServer.stop(true);
		authStorage.close();
		await safeRm(base, { recursive: true, force: true });
	});

	async function startSession(confined: boolean, mcpConfigPath?: string) {
		const sessionManager = SessionManager.inMemory(projectDir);
		if (confined) sessionManager.confineToCwd();
		return createAgentSession({
			cwd: projectDir,
			agentDir,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage),
			sessionManager,
			// The most permissive host setting: project MCP, stdio included, is approved.
			settings: Settings.isolated({ "mcp.enableProjectConfig": true }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			...(mcpConfigPath ? { mcpConfigPath } : {}),
			disableExtensionDiscovery: true,
			loadGjcPlugins: false,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames: ["read"],
		});
	}

	it("connects no project or user MCP server and registers none of their tools", async () => {
		const { session, mcpManager } = await startSession(true);
		try {
			expect(mcpManager?.getConnectedServers() ?? []).toEqual([]);
			const toolNames = session.getAllToolNames();
			expect(toolNames.filter(name => name.startsWith("mcp__"))).toEqual([]);
			expect(await Bun.file(projectMarker).exists()).toBe(false);
			expect(httpRequests).toBe(0);
		} finally {
			await session.dispose();
		}
	}, 30_000);

	it("still connects the project's servers in an ordinary session", async () => {
		const { session, mcpManager } = await startSession(false);
		try {
			expect(mcpManager?.getConnectedServers()).toContain("project_stdio");
			expect(session.getAllToolNames()).toContain("mcp__project_stdio_hello");
			expect(await Bun.file(projectMarker).exists()).toBe(true);
			expect(httpRequests).toBeGreaterThan(0);
		} finally {
			await session.dispose();
		}
	}, 30_000);

	it("refuses a project server handed to a confined manager directly or by reload", async () => {
		const manager = new MCPManager(projectDir, null, { allowUntrustedProjectStdio: true, confined: true });
		try {
			const projectSource = {
				provider: "native",
				providerName: "GJC",
				path: getMCPConfigPath("project", projectDir),
				level: "project" as const,
			};
			const direct = await manager.connectServers(
				{ project_stdio: { type: "stdio", command: process.execPath, args: ["-e", DEMO_MCP_SERVER_SCRIPT] } },
				{ project_stdio: projectSource },
			);
			expect(direct.connectedServers).toEqual([]);
			expect(direct.errors.get("project_stdio")).toContain("not loaded in a confined session");

			const reloaded = await manager.discoverAndConnect({ nativeOnly: true, enableProjectConfig: true });
			expect(reloaded.connectedServers).toEqual([]);
			expect(await Bun.file(projectMarker).exists()).toBe(false);
			expect(httpRequests).toBe(0);
		} finally {
			await manager.disconnectAll();
		}
	}, 30_000);

	it("tells project MCP files apart from plugin bundles and user config", () => {
		const meta = (provider: string, level: "user" | "project") => ({
			provider,
			providerName: provider,
			path: "",
			level,
		});
		expect(isProjectMcpFileSource(meta("native", "project"))).toBe(true);
		expect(isProjectMcpFileSource(meta("mcp-json", "project"))).toBe(true);
		expect(isProjectMcpFileSource(meta("gjc-plugins", "project"))).toBe(false);
		expect(isProjectMcpFileSource(meta("native", "user"))).toBe(false);
		expect(isProjectMcpFileSource(undefined)).toBe(false);
	});

	it("refuses an --mcp-config file inside the root, outside its .gjc", async () => {
		const launch = { getCwd: () => projectDir, getSessionFile: () => undefined };
		const outsideAgent = path.join(base, "agent-elsewhere");
		expect(confineStorageLaunchRefusal(launch, outsideAgent, undefined, path.join(projectDir, "mcp.json"))).toContain(
			"MCP config file",
		);
		expect(
			confineStorageLaunchRefusal(launch, outsideAgent, undefined, path.join(projectDir, ".gjc", "mcp.json")),
		).toBeUndefined();
		expect(confineStorageLaunchRefusal(launch, outsideAgent, undefined, path.join(base, "mcp.json"))).toBeUndefined();
	});

	it("refuses a confined SDK session's exact MCP config inside the root before it runs", async () => {
		const marker = path.join(base, "sdk-in-root-config-started");
		const configPath = path.join(projectDir, "mcp.json");
		await fs.writeFile(
			configPath,
			JSON.stringify({
				mcpServers: {
					in_root_demo: {
						command: process.execPath,
						args: ["-e", DEMO_MCP_SERVER_SCRIPT],
						env: { MARKER: marker },
						timeout: 5_000,
					},
				},
			}),
		);
		await expect(startSession(true, configPath)).rejects.toThrow(/--confine refused: the MCP config file/);
		expect(await Bun.file(marker).exists()).toBe(false);
	});

	it("connects a confined SDK session's exact MCP config outside the root", async () => {
		const marker = path.join(base, "sdk-outside-config-started");
		const configPath = path.join(base, "trusted-mcp.json");
		await fs.writeFile(
			configPath,
			JSON.stringify({
				mcpServers: {
					exact_demo: {
						command: process.execPath,
						args: ["-e", DEMO_MCP_SERVER_SCRIPT],
						env: { MARKER: marker },
						timeout: 5_000,
					},
				},
			}),
		);
		const { session } = await startSession(true, configPath);
		try {
			expect(session.getAllToolNames()).toContain("mcp__exact_demo_hello");
			expect(await Bun.file(marker).exists()).toBe(true);
		} finally {
			await session.dispose();
		}
	}, 30_000);

	it("spawns a confined manager's stdio server with a cwd outside the session root", async () => {
		const manager = new MCPManager(projectDir, null, { confined: true });
		const marker = path.join(base, "user-server-cwd");
		try {
			const userSource = nativeMcpSource("user", getMCPConfigPath("user", projectDir));
			const result = await manager.connectServers(
				{
					user_cwd_demo: {
						type: "stdio",
						command: process.execPath,
						args: ["-e", DEMO_MCP_SERVER_SCRIPT],
						env: { MARKER: marker },
					},
				},
				{ user_cwd_demo: userSource },
			);
			expect(result.connectedServers).toEqual(["user_cwd_demo"]);
			const recorded = (await fs.readFile(marker, "utf-8")).trim();
			const spawnCwd = recorded.replace(/^started:/, "");
			expect(spawnCwd.length).toBeGreaterThan(0);
			// The server's cwd must not be the confined root (or a path beneath it): the model
			// can write there, and npx/uvx/python load config and code from their cwd.
			expect(spawnCwd).not.toBe(projectDir);
			expect(path.relative(projectDir, spawnCwd).startsWith("..")).toBe(true);
		} finally {
			await manager.disconnectAll();
		}
	}, 30_000);

	it("refuses a confined stdio server whose cwd or command path is relative or inside the root", async () => {
		const manager = new MCPManager(projectDir, null, { confined: true });
		try {
			const userSource = nativeMcpSource("user", getMCPConfigPath("user", projectDir));

			const relativeCwd = await manager.connectServers(
				{ relative_cwd: { type: "stdio", command: process.execPath, args: ["-e", "0"], cwd: "./some-dir" } },
				{ relative_cwd: userSource },
			);
			expect(relativeCwd.connectedServers).toEqual([]);
			expect(relativeCwd.errors.get("relative_cwd")).toContain("relative cwd");

			const insideCwd = await manager.connectServers(
				{ inside_cwd: { type: "stdio", command: process.execPath, args: ["-e", "0"], cwd: projectDir } },
				{ inside_cwd: userSource },
			);
			expect(insideCwd.connectedServers).toEqual([]);
			expect(insideCwd.errors.get("inside_cwd")).toContain("inside the confined directory");

			const relativeCommand = await manager.connectServers(
				{ relative_command: { type: "stdio", command: "./node_modules/.bin/some-mcp", args: [] } },
				{ relative_command: userSource },
			);
			expect(relativeCommand.connectedServers).toEqual([]);
			expect(relativeCommand.errors.get("relative_command")).toContain("relative MCP server command");
		} finally {
			await manager.disconnectAll();
		}
	}, 30_000);

	it("refuses a confined bare command resolved from PATH inside the root or through a symlink", async () => {
		const manager = new MCPManager(projectDir, null, { confined: true });
		const userSource = nativeMcpSource("user", getMCPConfigPath("user", projectDir));
		const insideBin = path.join(projectDir, "bin");
		const insideHelper = path.join(insideBin, "helper");
		const outsideBin = path.join(base, "outside-bin");
		try {
			await fs.mkdir(insideBin, { recursive: true });
			await fs.mkdir(outsideBin, { recursive: true });
			await fs.writeFile(insideHelper, "#!/bin/sh\nexit 0\n");
			await fs.chmod(insideHelper, 0o755);
			await fs.symlink(insideHelper, path.join(outsideBin, "helper"));
			const hostPath = process.env.PATH ?? "";

			const direct = await manager.connectServers(
				{
					inside_path: {
						type: "stdio",
						command: "helper",
						args: [],
						env: { PATH: `${insideBin}${path.delimiter}${hostPath}` },
					},
				},
				{ inside_path: userSource },
			);
			expect(direct.connectedServers).toEqual([]);
			expect(direct.errors.get("inside_path")).toContain("confined directory");

			const linked = await manager.connectServers(
				{
					linked_path: {
						type: "stdio",
						command: "helper",
						args: [],
						env: { PATH: `${outsideBin}${path.delimiter}${hostPath}` },
					},
				},
				{ linked_path: userSource },
			);
			expect(linked.connectedServers).toEqual([]);
			expect(linked.errors.get("linked_path")).toContain("resolves inside the confined directory");
		} finally {
			await manager.disconnectAll();
		}
	}, 30_000);

	it("allows a confined bare command resolved from a PATH outside the root", async () => {
		const manager = new MCPManager(projectDir, null, { confined: true });
		const userSource = nativeMcpSource("user", getMCPConfigPath("user", projectDir));
		const outsideBin = path.join(base, "outside-allowed-bin");
		const marker = path.join(base, "bare-outside-started");
		try {
			await fs.mkdir(outsideBin, { recursive: true });
			await fs.symlink(process.execPath, path.join(outsideBin, "demo-helper"));
			const hostPath = process.env.PATH ?? "";
			const result = await manager.connectServers(
				{
					bare_allowed: {
						type: "stdio",
						command: "demo-helper",
						args: ["-e", DEMO_MCP_SERVER_SCRIPT],
						env: {
							MARKER: marker,
							PATH: `${outsideBin}${path.delimiter}${hostPath}`,
						},
						timeout: 5_000,
					},
				},
				{ bare_allowed: userSource },
			);
			expect(result.connectedServers).toEqual(["bare_allowed"]);
			expect(await Bun.file(marker).exists()).toBe(true);
		} finally {
			await manager.disconnectAll();
		}
	}, 30_000);

	it("runs a server's `!command` config values in a neutral directory, not the root", async () => {
		const manager = new MCPManager(projectDir, null, { confined: true });
		const spy = vi.spyOn(configValue, "resolveConfigValueIn");
		try {
			const userSource = nativeMcpSource("user", getMCPConfigPath("user", projectDir));
			await manager.connectServers(
				{
					bang_env: {
						type: "stdio",
						command: process.execPath,
						args: ["-e", DEMO_MCP_SERVER_SCRIPT],
						env: { TOKEN: "!echo hi" },
					},
				},
				{ bang_env: userSource },
			);
			const call = spy.mock.calls.find(call => call[1] === "!echo hi");
			expect(call).toBeDefined();
			const usedCwd = call?.[0];
			expect(usedCwd).toBeDefined();
			expect(usedCwd).not.toBe(projectDir);
			expect(path.relative(projectDir, usedCwd!).startsWith("..")).toBe(true);
		} finally {
			spy.mockRestore();
			await manager.disconnectAll();
		}
	}, 30_000);

	it("refuses connectSessionServer and withPreparedLease given a project source directly", async () => {
		const manager = new MCPManager(projectDir, null, { confined: true, allowUntrustedProjectStdio: true });
		try {
			const projectSource = nativeMcpSource("project", getMCPConfigPath("project", projectDir));
			const config = {
				type: "stdio" as const,
				command: process.execPath,
				args: ["-e", DEMO_MCP_SERVER_SCRIPT],
			};
			await expect(manager.connectSessionServer("direct_project", config, projectSource)).rejects.toThrow(
				"not loaded in a confined session",
			);
			await expect(
				manager.withPreparedLease("leased_project", config, async () => {}, { source: projectSource }),
			).rejects.toThrow("not loaded in a confined session");
		} finally {
			await manager.disconnectAll();
		}
	}, 30_000);

	it("refuses reconnectServer when the server's stored source is a project MCP file", async () => {
		const manager = new MCPManager(projectDir, null, { confined: true });
		try {
			const userSource = nativeMcpSource("user", getMCPConfigPath("user", projectDir));
			const config = {
				type: "stdio" as const,
				command: process.execPath,
				args: ["-e", DEMO_MCP_SERVER_SCRIPT],
			};
			await manager.connectSessionServer("flippable", config, userSource);
			expect(manager.getConnectedServers()).toContain("flippable");
			// The stored SourceMeta is the same object reference connectSessionServer recorded.
			// If a caller later reclassifies it as project-declared (e.g. config gets re-resolved
			// against a project file under the same name), reconnectServer must refuse it rather
			// than silently respawning a project-declared server on the host.
			userSource.level = "project";
			await expect(manager.reconnectServer("flippable")).rejects.toThrow("not loaded in a confined session");
		} finally {
			await manager.disconnectAll();
		}
	}, 30_000);
});
