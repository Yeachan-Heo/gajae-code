import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage, getBundledModel } from "@gajae-code/ai";
import * as z from "zod/v4";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { CustomTool } from "../../src/extensibility/custom-tools/types";
import { MCPManager } from "../../src/runtime-mcp/manager";
import { type CreateAgentSessionOptions, createAgentSession } from "../../src/sdk";
import { SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools/index";
import { createTools, hasMcpCatalogSource, resolveEffectiveDiscoveryMode } from "../../src/tools/index";

const SESSION_TIMEOUT_MS = 60_000;

/** Builds a session under `mcp.discoveryMode` and reports whether MCP-only discovery survived. */
async function discoveryEnabledFor(
	build: (manager: MCPManager) => Partial<CreateAgentSessionOptions>,
): Promise<{ enabled: boolean; activeToolNames: string[] }> {
	const cwd = await mkdtemp(join(tmpdir(), "gjc-nomcp-discovery-"));
	const manager = new MCPManager(cwd);
	const authStorage = await AuthStorage.create(":memory:");
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		session = (
			await createAgentSession({
				cwd,
				agentDir: cwd,
				modelRegistry: new ModelRegistry(authStorage),
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({ "tools.discoveryMode": "off", "mcp.discoveryMode": true }),
				model: getBundledModel("openai", "gpt-4o-mini"),
				disableExtensionDiscovery: true,
				loadGjcPlugins: false,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
				...build(manager),
			})
		).session;
		return { enabled: session.isToolDiscoveryEnabled(), activeToolNames: session.getActiveToolNames() };
	} finally {
		await session?.dispose();
		await manager.disconnectAll();
		await rm(cwd, { recursive: true, force: true });
	}
}

function makeSession(overrides: Record<string, unknown> = {}, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		isToolDiscoveryEnabled: () => true,
		getSelectedDiscoveredToolNames: () => [],
		activateDiscoveredTools: async names => names,
		settings: Settings.isolated({
			"goal.enabled": false,
			"find.enabled": true,
			"search.enabled": true,
			"skill.enabled": false,
			"eval.py": false,
			"eval.js": false,
			...overrides,
		}),
		...extra,
	};
}

describe("resolveEffectiveDiscoveryMode without an MCP catalog source", () => {
	test("turns off mcp-only discovery when no catalog source and no explicit config is set", () => {
		const settings = Settings.isolated({ "tools.discoveryMode": "mcp-only" });
		expect(resolveEffectiveDiscoveryMode(settings, undefined, false)).toBe("off");
		expect(resolveEffectiveDiscoveryMode(settings, undefined, true)).toBe("mcp-only");
		expect(resolveEffectiveDiscoveryMode(settings, undefined)).toBe("mcp-only");
	});

	test("turns off mcp.discoveryMode fallback when no catalog source and no explicit config is set", () => {
		const settings = Settings.isolated({ "tools.discoveryMode": "off", "mcp.discoveryMode": true });
		expect(resolveEffectiveDiscoveryMode(settings, undefined, false)).toBe("off");
		expect(resolveEffectiveDiscoveryMode(settings, undefined, true)).toBe("mcp-only");
	});

	test("keeps mcp-only discovery when an explicit mcpConfigPath is provided", () => {
		const settings = Settings.isolated({ "tools.discoveryMode": "mcp-only" });
		expect(resolveEffectiveDiscoveryMode(settings, "/tmp/mcp.json", false)).toBe("mcp-only");
	});

	test("keeps full discovery mode active when tools.discoveryMode is all", () => {
		const settings = Settings.isolated({ "tools.discoveryMode": "all" });
		expect(resolveEffectiveDiscoveryMode(settings, undefined, false)).toBe("all");
	});

	test("createTools omits search_tool_bm25 without a catalog source while retaining it when one exists", async () => {
		const requested = ["read", "bash", "edit", "write", "search", "find", "search_tool_bm25"];
		const disabled = await createTools(
			makeSession({ "tools.discoveryMode": "mcp-only" }, { mcpCatalogSourceAvailable: false }),
			requested,
		);
		expect(disabled.map(t => t.name)).not.toContain("search_tool_bm25");
		expect(disabled.map(t => t.name)).toEqual(
			expect.arrayContaining(["read", "bash", "edit", "write", "search", "find"]),
		);

		const enabled = await createTools(
			makeSession({ "tools.discoveryMode": "mcp-only" }, { mcpCatalogSourceAvailable: true }),
			requested,
		);
		expect(enabled.map(t => t.name)).toContain("search_tool_bm25");
	});

	test("a supplied manager is a catalog source even when conventional autoload is disabled", () => {
		expect(hasMcpCatalogSource({ enableMcpAutoload: false, hasSuppliedMcpManager: false })).toBe(false);
		expect(hasMcpCatalogSource({ enableMcpAutoload: false, hasSuppliedMcpManager: true })).toBe(true);
		expect(hasMcpCatalogSource({ enableMcpAutoload: true, hasSuppliedMcpManager: false })).toBe(true);
		expect(hasMcpCatalogSource({ hasSuppliedMcpManager: false })).toBe(true);
	});

	test("a session that cannot autoload only has a catalog source from a supplied manager", () => {
		const cannotAutoload = { conventionalAutoloadAllowed: false };
		expect(hasMcpCatalogSource({ ...cannotAutoload, hasSuppliedMcpManager: false })).toBe(false);
		expect(hasMcpCatalogSource({ ...cannotAutoload, enableMcpAutoload: true, hasSuppliedMcpManager: false })).toBe(
			false,
		);
		expect(hasMcpCatalogSource({ ...cannotAutoload, enableMcpAutoload: true, hasSuppliedMcpManager: true })).toBe(
			true,
		);
	});
});

describe("createAgentSession MCP-only discovery under --no-mcp", () => {
	test(
		"a top-level session without any catalog source drops search_tool_bm25",
		async () => {
			const result = await discoveryEnabledFor(() => ({ enableMcpAutoload: false }));
			expect(result.enabled).toBe(false);
			expect(result.activeToolNames).not.toContain("search_tool_bm25");
		},
		SESSION_TIMEOUT_MS,
	);

	test(
		"a caller-owned manager keeps discovery for a top-level session",
		async () => {
			const result = await discoveryEnabledFor(manager => ({ enableMcpAutoload: false, mcpManager: manager }));
			expect(result.enabled).toBe(true);
			expect(result.activeToolNames).toContain("search_tool_bm25");
		},
		SESSION_TIMEOUT_MS,
	);

	test(
		"an inherited manager keeps discovery for a task child of a --no-mcp parent",
		async () => {
			const result = await discoveryEnabledFor(manager => ({
				enableMcpAutoload: false,
				inheritedMcpManager: manager,
				parentTaskPrefix: "0-Inherited",
			}));
			expect(result.enabled).toBe(true);
			expect(result.activeToolNames).toContain("search_tool_bm25");
		},
		SESSION_TIMEOUT_MS,
	);

	test(
		"a task child without an inherited manager drops search_tool_bm25",
		async () => {
			const noMcpChild = await discoveryEnabledFor(() => ({
				enableMcpAutoload: false,
				parentTaskPrefix: "0-NoMcp",
			}));
			expect(noMcpChild.enabled).toBe(false);
			expect(noMcpChild.activeToolNames).not.toContain("search_tool_bm25");

			// Exact-config/tools-only parents drop their manager before spawning a child while
			// keeping default autoload; the child cannot autoload on its own.
			const exactConfigParentChild = await discoveryEnabledFor(() => ({ parentTaskPrefix: "0-ExactConfig" }));
			expect(exactConfigParentChild.enabled).toBe(false);
			expect(exactConfigParentChild.activeToolNames).not.toContain("search_tool_bm25");
		},
		SESSION_TIMEOUT_MS,
	);

	test(
		"inline MCP bridge tools keep discovery and stay deferred, unlike an ordinary mcp__-named tool",
		async () => {
			const inlineTool = (bridge: boolean): CustomTool =>
				({
					name: "mcp__docs_lookup",
					label: "docs/lookup",
					description: "Look up docs",
					...(bridge ? { mcpServerName: "docs", mcpToolName: "lookup" } : {}),
					parameters: z.object({ query: z.string() }),
					async execute() {
						return { content: [{ type: "text", text: "ok" }] };
					},
				}) as CustomTool;

			const bridge = await discoveryEnabledFor(() => ({
				enableMcpAutoload: false,
				customTools: [inlineTool(true)],
			}));
			expect(bridge.enabled).toBe(true);
			expect(bridge.activeToolNames).toContain("search_tool_bm25");
			expect(bridge.activeToolNames).not.toContain("mcp__docs_lookup");

			const local = await discoveryEnabledFor(() => ({
				enableMcpAutoload: false,
				customTools: [inlineTool(false)],
			}));
			expect(local.enabled).toBe(false);
			expect(local.activeToolNames).not.toContain("search_tool_bm25");
			expect(local.activeToolNames).toContain("mcp__docs_lookup");
		},
		SESSION_TIMEOUT_MS,
	);
});
