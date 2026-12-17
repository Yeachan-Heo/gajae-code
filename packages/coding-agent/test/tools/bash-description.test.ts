import { describe, expect, it } from "bun:test";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { stubBashExecutorSettings } from "../helpers/tool-session-settings";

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

describe("bash tool description", () => {
	it("requires bash syntax for local commands instead of PowerShell or cmd, including on Windows", () => {
		const description = createBashTool().description;

		expect(description).toContain("Always use bash syntax for local commands, even on Windows");
		expect(description).toContain("not PowerShell or cmd");
		expect(description).toContain("Remove-Item");
		expect(description).toContain("$env:");
	});

	it("qualifies the bash requirement for a custom shellPath or an ACP client terminal", () => {
		const description = createBashTool().description;

		expect(description).toContain("custom `shellPath`");
		expect(description).toContain("ACP client terminal");
		expect(description).toContain("use the syntax of that shell instead");
	});
});
