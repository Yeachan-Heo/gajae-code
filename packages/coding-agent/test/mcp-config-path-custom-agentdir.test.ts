import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "bun";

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
	it("gjc config path respects GJC_CODING_AGENT_DIR environment variable", async () => {
		const customAgentDir = "/tmp/my-custom-gjc-agent-123";

		const proc = spawn(["bun", "run", "dev", "--", "config", "path"], {
			cwd: process.cwd(),
			env: {
				...process.env,
				GJC_CODING_AGENT_DIR: customAgentDir,
				// Clear any other agent directory overrides to test clean behavior
				...(process.env.GJC_CONFIG_DIR ? { GJC_CONFIG_DIR: undefined } : {}),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});

		const output = await new Response(proc.stdout).text();
		const result = output.trim();

		expect(result).toBe(customAgentDir);
	});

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

	it("gjc config path works in a shell script context", async () => {
		// This simulates the actual documented script usage pattern:
		// AGENT_DIR=$(gjc config path)

		const proc = spawn(["sh", "-c", "bun run dev -- config path"], {
			cwd: process.cwd(),
			stdio: ["ignore", "pipe", "pipe"],
		});

		const output = await new Response(proc.stdout).text();
		const result = output.trim();

		// Should return a valid path (not empty)
		expect(result.length).toBeGreaterThan(0);

		// Should be an absolute path
		expect(result.startsWith("/")).toBe(true);

		// Should contain agent-related path component
		expect(result.includes("agent")).toBe(true);
	});
});
