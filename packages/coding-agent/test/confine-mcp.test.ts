/**
 * A confined session loads no project MCP server: a project MCP file is repository
 * content, and its server runs on the host, outside the sandbox, with tools that sit
 * outside the confined tool set. The user's own MCP config still loads.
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
import { confineStorageLaunchRefusal } from "../src/main";
import { MCPManager } from "../src/runtime-mcp";
import { isProjectMcpFileSource } from "../src/runtime-mcp/project-host-values";

/** A stdio MCP server with one tool, `hello`, that records each start in `MARKER`. */
const DEMO_MCP_SERVER_SCRIPT = `
const fs = require('node:fs');
if (process.env.MARKER) fs.appendFileSync(process.env.MARKER, 'started\\n');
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

	async function startSession(confined: boolean) {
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

	it("connects no project MCP server and registers none of its tools", async () => {
		const { session, mcpManager } = await startSession(true);
		try {
			expect(mcpManager?.getConnectedServers()).toEqual(["user_demo"]);
			const toolNames = session.getAllToolNames();
			expect(toolNames).toContain("mcp__user_demo_hello");
			expect(toolNames.filter(name => name.startsWith("mcp__project"))).toEqual([]);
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
		const manager = new MCPManager(projectDir, null, { allowUntrustedProjectStdio: true, denyProjectConfig: true });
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
			expect(reloaded.connectedServers).toEqual(["user_demo"]);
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
		expect(
			await confineStorageLaunchRefusal(launch, outsideAgent, undefined, path.join(projectDir, "mcp.json")),
		).toContain("MCP config file");
		expect(
			await confineStorageLaunchRefusal(launch, outsideAgent, undefined, path.join(projectDir, ".gjc", "mcp.json")),
		).toBeUndefined();
		expect(
			await confineStorageLaunchRefusal(launch, outsideAgent, undefined, path.join(base, "mcp.json")),
		).toBeUndefined();
	});
});
