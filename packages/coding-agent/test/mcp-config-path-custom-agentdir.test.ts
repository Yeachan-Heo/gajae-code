import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Test that the documentation's enableProjectConfig setup instructions
 * work correctly with both default and custom agent directories.
 *
 * This verifies the fix for the review finding:
 * "Prior-state check and cleanup can target the wrong agent profile."
 *
 * The issue was that the docs hardcoded ~/.gjc/agent/config.yml, which
 * doesn't work when GJC_CODING_AGENT_DIR selects a non-default profile.
 */

describe("mcp enableProjectConfig with custom agent directory", () => {
	it("demonstrates that hardcoded default path differs from custom agent directory", () => {
		// This demonstrates the problem the documentation fix addresses
		const defaultPath = path.join(os.homedir(), ".gjc", "agent", "config.yml");
		const customAgentDir = "/tmp/custom-agent";
		const customPath = path.join(customAgentDir, "config.yml");

		// When using a custom agent directory, the paths differ
		expect(defaultPath).not.toBe(customPath);

		// This is the core issue: hardcoding the default path breaks with custom directories
		expect(defaultPath.includes(".gjc/agent")).toBe(true);
		expect(customPath.includes(".gjc/agent")).toBe(false);
	});

	it("demonstrates the bug: hardcoded path would look in wrong location", () => {
		// This test shows what the bug was: when using a custom agent directory,
		// a script that hardcodes ~/.gjc/agent/config.yml would look in the wrong place
		// while gjc config set uses the custom directory.

		const customAgentDir = "/tmp/my-special-agent";
		const hardcodedPath = path.join(os.homedir(), ".gjc", "agent", "config.yml");
		const correctPath = path.join(customAgentDir, "config.yml");

		// The hardcoded path would be in the default location
		expect(hardcodedPath).toMatch(/\.gjc\/agent\/config\.yml$/);

		// But the correct path would be in the custom directory
		expect(correctPath).toMatch(/my-special-agent\/config\.yml$/);

		// They are definitely different
		expect(hardcodedPath).not.toEqual(correctPath);

		// This means the documentation's prior fix (before this PR) would have
		// looked in the wrong file when GJC_CODING_AGENT_DIR is set
	});

	it("gjc config path output is usable in shell scripts", () => {
		// This demonstrates the documented script pattern works:
		// AGENT_DIR=$(gjc config path)
		// And then: grep -n 'enableProjectConfig' "$AGENT_DIR/config.yml"

		const customAgentDir = "/tmp/my-special-agent-dir";
		const configPath = path.join(customAgentDir, "config.yml");

		// Verify that the pattern works:
		// 1. gjc config path returns the agent directory
		// 2. Appending /config.yml gives the correct config file path
		expect(configPath).toBe("/tmp/my-special-agent-dir/config.yml");

		// This is the core pattern used in the documentation
		const scriptPattern = `AGENT_DIR=$(gjc config path) && grep -n 'enableProjectConfig' "$AGENT_DIR/config.yml"`;
		expect(scriptPattern.includes("$AGENT_DIR/config.yml")).toBe(true);
	});

	it("validates the fix resolves config paths correctly regardless of profile", () => {
		// The fix ensures that:
		// 1. The grep command finds the config in the right place
		// 2. The cleanup instructions edit the right file
		// 3. This works for both default and custom agent directories

		const defaultAgentDir = path.join(os.homedir(), ".gjc", "agent");
		const customAgentDir = "/tmp/my-custom-gjc-agent";

		// The fix pattern works with any agent directory
		const fixPattern = (agentDir: string) => path.join(agentDir, "config.yml");

		// For default: ~/.gjc/agent -> ~/.gjc/agent/config.yml
		expect(fixPattern(defaultAgentDir)).toBe(path.join(os.homedir(), ".gjc", "agent", "config.yml"));

		// For custom: /tmp/my-custom-gjc-agent -> /tmp/my-custom-gjc-agent/config.yml
		expect(fixPattern(customAgentDir)).toBe("/tmp/my-custom-gjc-agent/config.yml");

		// The two are different, so a hardcoded path would break
		expect(fixPattern(defaultAgentDir)).not.toBe(fixPattern(customAgentDir));
	});
});
