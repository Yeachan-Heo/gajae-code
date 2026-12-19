import { afterEach, describe, expect, it } from "bun:test";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import { stubBashExecutorSettings } from "./helpers/tool-session-settings";

function createBashTool(): BashTool {
	const session = {
		cwd: process.cwd(),
		getSessionFile: () => null,
		getSessionId: () => "bash-description-test",
		settings: {
			has(key: string) {
				return this.get(key) !== undefined;
			},
			get(key: string) {
				if (key === "async.enabled") return false;
				if (key === "bash.autoBackground.enabled") return false;
				if (key === "bash.autoBackground.thresholdMs") return 60_000;
				return undefined;
			},
			...stubBashExecutorSettings,
		},
	} as unknown as ToolSession;
	return new BashTool(session);
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

function bashDescriptionOn(platform: NodeJS.Platform): string {
	Object.defineProperty(process, "platform", { configurable: true, value: platform });
	try {
		return createBashTool().description;
	} finally {
		if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
	}
}

afterEach(() => {
	if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
});

describe("bash tool description shell guidance", () => {
	it("renders bash-syntax guidance once on every platform without a duplicate Windows-only hint", () => {
		for (const platform of ["win32", "linux", "darwin"] as const) {
			const description = bashDescriptionOn(platform);
			expect(description).toContain("Always use bash syntax for local commands, even on Windows");
			expect(description.split("Always use bash syntax for local commands").length - 1).toBe(1);
			expect(description).not.toContain("This host is Windows, but this tool runs a bash-compatible shell");
		}
	});

	it("renders the same bash description on every host platform", () => {
		const descriptions = new Set([
			bashDescriptionOn("win32"),
			bashDescriptionOn("linux"),
			bashDescriptionOn("darwin"),
		]);
		expect(descriptions.size).toBe(1);
	});
});
