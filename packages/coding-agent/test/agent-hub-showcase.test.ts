import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AGENT_HUB_SHOWCASE_ENTRIES } from "./fixtures/tui/agent-hub-showcase";

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "../../..");

test("Agent Hub showcase captures every required state with valid files, widths, and provenance", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-hub-showcase-"));
	try {
		const capture = Bun.spawn(["bun", "packages/coding-agent/scripts/capture-agent-hub-showcase.ts", "--out", root], {
			cwd: REPOSITORY_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await capture.exited).toBe(0);
		const manifest = JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8"));
		expect(manifest.entries).toHaveLength(AGENT_HUB_SHOWCASE_ENTRIES.length);
		const verify = Bun.spawn(["bun", "packages/coding-agent/scripts/verify-agent-hub-showcase.ts", "--out", root], {
			cwd: REPOSITORY_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await verify.exited).toBe(0);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 120_000);
