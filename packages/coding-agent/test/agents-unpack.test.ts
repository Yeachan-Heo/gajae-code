import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { YAML } from "bun";
import { runAgentsCommand } from "../src/cli/agents-cli";
import { parseAgentFields } from "../src/discovery/helpers";
import taskPrompt from "../src/prompts/tools/task.md" with { type: "text" };
import { getBundledAgent } from "../src/task/agents";

describe("bundled critic fork context", () => {
	it("excludes external search from the bundled reviewer's executable tool allowlist", () => {
		const critic = getBundledAgent("critic");
		expect(critic?.tools).toContain("read");
		expect(critic?.tools).not.toContain("web_search");
		expect(critic?.urlReads).toBe("forbidden");
	});

	it("advertises critic alongside the other fork-context roles", () => {
		expect(taskPrompt).toContain("Bundled agents that support it: `executor`, `architect`, `critic`");
	});

	it("preserves fork-context permission through unpack and discovery", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agents-unpack-"));
		const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			await runAgentsCommand({ action: "unpack", flags: { dir, json: true } });
			for (const role of ["critic", "architect", "executor"]) {
				const text = await Bun.file(path.join(dir, `${role}.md`)).text();
				const frontmatter = YAML.parse(text.split("---")[1]) as Record<string, unknown>;
				expect(parseAgentFields(frontmatter)?.forkContext).toBe("allowed");
				if (role === "critic") {
					expect(parseAgentFields(frontmatter)?.tools).toContain("read");
					expect(parseAgentFields(frontmatter)?.tools).not.toContain("web_search");
					expect(parseAgentFields(frontmatter)?.urlReads).toBe("forbidden");
				}
			}
		} finally {
			stdout.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
