import { describe, expect, test } from "bun:test";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools/index";
import { createTools, resolveEffectiveDiscoveryMode } from "../../src/tools/index";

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

describe("resolveEffectiveDiscoveryMode with enableMcpAutoload", () => {
	test("turns off mcp-only discovery when autoload is disabled and no explicit config is set", () => {
		const settings = Settings.isolated({ "tools.discoveryMode": "mcp-only" });
		expect(resolveEffectiveDiscoveryMode(settings, undefined, false)).toBe("off");
		expect(resolveEffectiveDiscoveryMode(settings, undefined, true)).toBe("mcp-only");
		expect(resolveEffectiveDiscoveryMode(settings, undefined)).toBe("mcp-only");
	});

	test("turns off mcp.discoveryMode fallback when autoload is disabled and no explicit config is set", () => {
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

	test("createTools omits search_tool_bm25 under --no-mcp mcp-only while retaining it when autoload is enabled", async () => {
		const requested = ["read", "bash", "edit", "write", "search", "find", "search_tool_bm25"];
		const disabled = await createTools(
			makeSession({ "tools.discoveryMode": "mcp-only" }, { enableMcpAutoload: false }),
			requested,
		);
		expect(disabled.map(t => t.name)).not.toContain("search_tool_bm25");
		expect(disabled.map(t => t.name)).toEqual(
			expect.arrayContaining(["read", "bash", "edit", "write", "search", "find"]),
		);

		const enabled = await createTools(
			makeSession({ "tools.discoveryMode": "mcp-only" }, { enableMcpAutoload: true }),
			requested,
		);
		expect(enabled.map(t => t.name)).toContain("search_tool_bm25");
	});
});
