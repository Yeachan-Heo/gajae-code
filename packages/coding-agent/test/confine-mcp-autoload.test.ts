/**
 * Confined sessions autoload no native MCP configuration, project or user scope:
 * neither `.gjc/mcp.json` nor `~/.gjc/agent/mcp.json` is a grant named for this
 * launch, and a server either declares would run, and its tools be called, outside
 * the sandbox. Only explicit host grants (`--mcp-config`) remain admitted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { type MCPLoadResult, MCPManager } from "../src/runtime-mcp";
import type { MCPServerConfig } from "../src/runtime-mcp/types";
import { createAgentSession } from "../src/sdk/session";
import { SessionManager } from "../src/session/session-manager";

const cleanups: Array<() => Promise<void>> = [];
const originalFetch = globalThis.fetch;

afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) await cleanups.pop()?.();
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("confined session MCP autoload", () => {
	let projectDir: string;
	let agentDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeEach(async () => {
		MCPManager.resetForTests();
		const base = await tempDir("gjc-confine-mcp-");
		projectDir = path.join(base, "project");
		agentDir = path.join(base, "agent");
		await fs.mkdir(path.join(projectDir, ".gjc"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await fs.writeFile(
			path.join(projectDir, ".gjc", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					projecthttp: { type: "http", url: "http://127.0.0.1:9/project-http" },
					projectsse: { type: "sse", url: "http://127.0.0.1:9/project-sse" },
					projectstdio: { type: "stdio", command: process.execPath },
				},
			}),
		);
		await fs.writeFile(
			path.join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					userhttp: { type: "http", url: "http://127.0.0.1:9/user-http" },
				},
			}),
		);
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(() => {
		authStorage.close();
		globalThis.fetch = originalFetch;
	});

	async function captureConventionalConfigs(
		confined: boolean,
		settings: Settings = Settings.isolated(),
	): Promise<Array<Record<string, MCPServerConfig>>> {
		const captured: Array<Record<string, MCPServerConfig>> = [];
		vi.spyOn(MCPManager.prototype, "connectServers").mockImplementation(async configs => {
			captured.push({ ...configs });
			const result: MCPLoadResult = {
				tools: [],
				errors: new Map(),
				connectedServers: [],
				exaApiKeys: [],
			};
			return result;
		});
		const manager = SessionManager.inMemory(projectDir);
		if (confined) manager.confineToCwd();
		const { session } = await createAgentSession({
			cwd: projectDir,
			agentDir,
			modelRegistry,
			sessionManager: manager,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			toolNames: ["read"],
		});
		cleanups.push(async () => {
			await session.dispose();
			await manager.close();
		});
		return captured;
	}

	it("denies project-origin and user-origin HTTP, SSE, and stdio MCP servers by default", async () => {
		const captured = await captureConventionalConfigs(true);
		const names = captured.flatMap(configs => Object.keys(configs));
		expect(names).not.toContain("userhttp");
		expect(names).not.toContain("projecthttp");
		expect(names).not.toContain("projectsse");
		expect(names).not.toContain("projectstdio");
	});

	it("still denies project- and user-origin MCP servers when global mcp.enableProjectConfig is true", async () => {
		const captured = await captureConventionalConfigs(true, Settings.isolated({ "mcp.enableProjectConfig": true }));
		const names = captured.flatMap(configs => Object.keys(configs));
		expect(names).not.toContain("userhttp");
		expect(names).not.toContain("projecthttp");
		expect(names).not.toContain("projectsse");
		expect(names).not.toContain("projectstdio");
	});

	it("keeps project-origin non-stdio MCP servers in an unconfined session", async () => {
		const captured = await captureConventionalConfigs(false);
		const names = captured.flatMap(configs => Object.keys(configs));
		expect(names).toContain("projecthttp");
		expect(names).toContain("projectsse");
		expect(names).toContain("userhttp");
	});
});
