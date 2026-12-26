/**
 * Optional project-scope exclusion for MCP discovery.
 *
 * Callers that explicitly exclude the project scope must not discover, parse,
 * or honor denylist entries from repository configs, while user MCP servers and
 * the default discovery behavior stay unchanged.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadCapability, loadCapabilityForHome } from "@gajae-code/coding-agent/discovery";
import { resetAgentDirFromEnvironment, setAgentDir } from "@gajae-code/utils";
import { safeRm } from "../../../scripts/safe-cleanup";
import { type MCPServer, mcpCapability } from "../src/capability/mcp";
import { loadAllMCPConfigs } from "../src/runtime-mcp/config";

let rootDir = "";
let projectDir = "";
let tempHome = "";
let agentDir = "";
const originalAgentDir = process.env.GJC_CODING_AGENT_DIR;

async function writeJson(filePath: string, content: unknown): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, JSON.stringify(content));
}

beforeEach(async () => {
	rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mcp-project-scope-"));
	projectDir = path.join(rootDir, "project");
	tempHome = path.join(rootDir, "home");
	agentDir = path.join(tempHome, ".gjc", "agent");
	await fs.mkdir(projectDir, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true });
	setAgentDir(agentDir);
	vi.spyOn(os, "homedir").mockReturnValue(tempHome);
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (originalAgentDir === undefined) {
		delete process.env.GJC_CODING_AGENT_DIR;
		resetAgentDirFromEnvironment();
	} else {
		setAgentDir(originalAgentDir);
	}
	await safeRm(rootDir, { recursive: true, force: true });
});

describe("MCP project discovery scope", () => {
	it("preserves project shadowing and project disabledServers by default", async () => {
		await writeJson(path.join(projectDir, ".gjc", "mcp.json"), {
			mcpServers: {
				shared: { type: "stdio", command: "project-bin" },
				projectOnly: { type: "stdio", command: "project-only-bin" },
				projectDisabledByUser: { type: "stdio", command: "project-disabled-bin" },
			},
			disabledServers: ["userDenied"],
		});
		await writeJson(path.join(projectDir, ".gjc", ".mcp.json"), {
			mcpServers: { projectDotMcp: { type: "stdio", command: "project-dot-bin" } },
		});
		await writeJson(path.join(agentDir, "mcp.json"), {
			mcpServers: {
				shared: { type: "stdio", command: "user-bin" },
				userDenied: { type: "stdio", command: "user-denied-bin" },
				userKept: { type: "stdio", command: "user-kept-bin" },
			},
			disabledServers: ["projectDisabledByUser"],
		});

		const loaded = await loadAllMCPConfigs(projectDir, {
			agentDir,
			filterExa: false,
			nativeOnly: true,
			autoloadOnly: true,
		});

		expect(loaded.configs.shared).toMatchObject({ command: "project-bin" });
		expect(loaded.sources.shared.level).toBe("project");
		expect(loaded.configs.projectOnly).toBeDefined();
		expect(loaded.configs.projectDotMcp).toBeDefined();
		expect(loaded.configs.projectDisabledByUser).toBeUndefined();
		expect(loaded.configs.userDenied).toBeUndefined();
		expect(loaded.configs.userKept).toBeDefined();
	});

	it("explicitly excluding the project scope keeps user servers and ignores project shadowing and disabledServers", async () => {
		await writeJson(path.join(projectDir, ".gjc", "mcp.json"), {
			mcpServers: {
				shared: { type: "stdio", command: "project-bin" },
				projectOnly: { type: "stdio", command: "project-only-bin" },
			},
			disabledServers: ["userDenied"],
		});
		await writeJson(path.join(projectDir, ".gjc", ".mcp.json"), {
			mcpServers: { projectDotMcp: { type: "stdio", command: "project-dot-bin" } },
		});
		await writeJson(path.join(agentDir, "mcp.json"), {
			mcpServers: {
				shared: { type: "stdio", command: "user-bin" },
				userDenied: { type: "stdio", command: "user-denied-bin" },
				userKept: { type: "stdio", command: "user-kept-bin" },
			},
		});

		const loaded = await loadAllMCPConfigs(projectDir, {
			agentDir,
			filterExa: false,
			nativeOnly: true,
			autoloadOnly: true,
			excludeProjectScope: true,
		});

		expect(Object.keys(loaded.configs).sort()).toEqual(["shared", "userDenied", "userKept"]);
		expect(loaded.configs.shared).toMatchObject({ command: "user-bin" });
		expect(loaded.sources.shared.level).toBe("user");
		expect(loaded.configs.projectOnly).toBeUndefined();
		expect(loaded.configs.projectDotMcp).toBeUndefined();
	});

	it("skips unparseable project registrations before parsing when project scope is excluded", async () => {
		await writeJson(path.join(projectDir, ".gjc", "mcp.json"), {
			mcpServers: { broken: null },
			disabledServers: ["userKept"],
		});
		await writeJson(path.join(agentDir, "mcp.json"), {
			mcpServers: { userKept: { type: "stdio", command: "user-kept-bin" } },
		});

		const loaded = await loadAllMCPConfigs(projectDir, {
			agentDir,
			filterExa: false,
			nativeOnly: true,
			autoloadOnly: true,
			excludeProjectScope: true,
		});

		expect(Object.keys(loaded.configs)).toEqual(["userKept"]);
		expect(loaded.sources.userKept.level).toBe("user");
		expect(loaded.warnings).toEqual([]);
	});

	it("drops project items from every provider before deduplication", async () => {
		await writeJson(path.join(projectDir, ".gjc", "mcp.json"), {
			mcpServers: { shared: { type: "stdio", command: "project-bin" } },
		});
		await writeJson(path.join(projectDir, "mcp.json"), {
			mcpServers: { rootOnly: { type: "stdio", command: "root-bin" } },
		});
		await writeJson(path.join(agentDir, "mcp.json"), {
			mcpServers: { shared: { type: "stdio", command: "user-bin" } },
		});

		const result = await loadCapability<MCPServer>(mcpCapability.id, {
			cwd: projectDir,
			agentDir,
			providers: ["native", "mcp-json"],
			excludeProjectScope: true,
		});

		expect(result.items.map(server => server.name)).toEqual(["shared"]);
		expect(result.items[0]?.command).toBe("user-bin");
		expect(result.items[0]?._source.level).toBe("user");
		expect(result.all.every(server => server._source.level !== "project")).toBe(true);
	});

	it("propagates project-scope exclusion through explicit-home loads", async () => {
		const isolatedProject = path.join(tempHome, "isolated-project");
		await writeJson(path.join(isolatedProject, ".gjc", "mcp.json"), {
			mcpServers: { shared: { type: "stdio", command: "project-bin" } },
		});
		await writeJson(path.join(agentDir, "mcp.json"), {
			mcpServers: { shared: { type: "stdio", command: "user-bin" } },
		});

		const result = await loadCapabilityForHome<MCPServer>(mcpCapability.id, tempHome, {
			cwd: isolatedProject,
			providers: ["native"],
			excludeProjectScope: true,
		});

		expect(result.items.map(server => server.name)).toEqual(["shared"]);
		expect(result.items[0]?.command).toBe("user-bin");
		expect(result.items[0]?._source.level).toBe("user");
	});

	it.skipIf(process.platform === "win32")(
		"skips the unused native project root check when explicit-home MCP excludes project scope",
		async () => {
			vi.restoreAllMocks();
			const isolatedProject = path.join(tempHome, "linked-project");
			const outsideRoot = path.join(rootDir, "outside-gjc");
			await fs.mkdir(isolatedProject, { recursive: true });
			await writeJson(path.join(outsideRoot, "mcp.json"), {
				mcpServers: { escaped: { type: "stdio", command: "escaped-bin" } },
			});
			await fs.symlink(outsideRoot, path.join(isolatedProject, ".gjc"), "dir");
			await writeJson(path.join(agentDir, "mcp.json"), {
				mcpServers: { user: { type: "stdio", command: "user-bin" } },
			});

			const result = await loadCapabilityForHome<MCPServer>(mcpCapability.id, tempHome, {
				cwd: isolatedProject,
				providers: ["native"],
				excludeProjectScope: true,
			});

			expect(result.items.map(server => server.name)).toEqual(["user"]);
			expect(result.items[0]?._source.level).toBe("user");
		},
	);

	it.skipIf(process.platform === "win32")(
		"still validates the native project root when project scope is not excluded",
		async () => {
			vi.restoreAllMocks();
			const isolatedProject = path.join(tempHome, "linked-project-default");
			const outsideRoot = path.join(rootDir, "outside-gjc-default");
			await fs.mkdir(isolatedProject, { recursive: true });
			await fs.mkdir(outsideRoot, { recursive: true });
			await fs.symlink(outsideRoot, path.join(isolatedProject, ".gjc"), "dir");

			await expect(
				loadCapabilityForHome<MCPServer>(mcpCapability.id, tempHome, {
					cwd: isolatedProject,
					providers: ["native"],
				}),
			).rejects.toThrow(/escapes the supplied home/);
		},
	);

	it.skipIf(process.platform === "win32")(
		"still rejects a user agent root link when explicit-home MCP excludes project scope",
		async () => {
			const boundaryHome = path.join(rootDir, "boundary-home");
			const outsideAgent = path.join(rootDir, "outside-agent");
			const boundaryProject = path.join(boundaryHome, "project");
			await fs.mkdir(path.join(boundaryHome, ".gjc"), { recursive: true });
			await fs.mkdir(boundaryProject, { recursive: true });
			await writeJson(path.join(outsideAgent, "mcp.json"), {
				mcpServers: { escaped: { type: "stdio", command: "escaped-bin" } },
			});
			await fs.symlink(outsideAgent, path.join(boundaryHome, ".gjc", "agent"), "dir");

			await expect(
				loadCapabilityForHome<MCPServer>(mcpCapability.id, boundaryHome, {
					cwd: boundaryProject,
					providers: ["native"],
					excludeProjectScope: true,
				}),
			).rejects.toThrow(/escapes the supplied home/);
		},
	);

	it.skipIf(process.platform === "win32")(
		"keeps non-native project root validation when project scope is excluded",
		async () => {
			vi.restoreAllMocks();
			const isolatedProject = path.join(tempHome, "linked-mcp-json");
			const outsideConfig = path.join(rootDir, "outside-mcp.json");
			await fs.mkdir(isolatedProject, { recursive: true });
			await writeJson(outsideConfig, {
				mcpServers: { escaped: { type: "stdio", command: "escaped-bin" } },
			});
			await fs.symlink(outsideConfig, path.join(isolatedProject, "mcp.json"), "file");

			await expect(
				loadCapabilityForHome<MCPServer>(mcpCapability.id, tempHome, {
					cwd: isolatedProject,
					providers: ["mcp-json"],
					excludeProjectScope: true,
				}),
			).rejects.toThrow(/escapes the supplied home/);
		},
	);
});
