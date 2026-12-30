import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AGENT_HUB_SHOWCASE_ENTRIES } from "./fixtures/tui/agent-hub-showcase";

const REPOSITORY_ROOT = path.resolve(import.meta.dir, "../../..");
const ATTACH_SOURCE_PATH = "packages/coding-agent/src/modes/attach-pending.ts";

function sha256(value: string): string {
	return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

test("Agent Hub showcase captures every required state with valid files, widths, and provenance", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-hub-showcase-"));
	try {
		const sentinel = path.join(root, "keep.txt");
		await fs.writeFile(sentinel, "unrelated");
		const capture = Bun.spawn(["bun", "packages/coding-agent/scripts/capture-agent-hub-showcase.ts", "--out", root], {
			cwd: REPOSITORY_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await capture.exited).toBe(0);
		expect(await fs.readFile(sentinel, "utf8")).toBe("unrelated");
		const manifest = JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8"));
		expect(manifest.entries).toHaveLength(AGENT_HUB_SHOWCASE_ENTRIES.length);
		const verify = Bun.spawn(["bun", "packages/coding-agent/scripts/verify-agent-hub-showcase.ts", "--out", root], {
			cwd: REPOSITORY_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await verify.exited).toBe(0);
		// A retained capture whose recorded attach-source digest no longer matches
		// current source bytes must fail even when every artifact hash still matches.
		const entry = manifest.entries[0];
		const metadataPath = path.join(root, String(entry.metadata_path));
		const metadata = JSON.parse(await fs.readFile(metadataPath, "utf8"));
		metadata.hashes.source[ATTACH_SOURCE_PATH] = "0".repeat(64);
		const metadataContent = `${JSON.stringify(metadata, null, 2)}\n`;
		await fs.writeFile(metadataPath, metadataContent);
		const metadataFile = (entry.files as Array<{ path: string; sha256: string; byte_length: number }>).find(
			file => file.path === entry.metadata_path,
		);
		expect(metadataFile).toBeDefined();
		metadataFile!.sha256 = sha256(metadataContent);
		metadataFile!.byte_length = Buffer.byteLength(metadataContent);
		await fs.writeFile(path.join(root, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
		const stale = Bun.spawn(["bun", "packages/coding-agent/scripts/verify-agent-hub-showcase.ts", "--out", root], {
			cwd: REPOSITORY_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await stale.exited).not.toBe(0);
		expect(await new Response(stale.stderr).text()).toContain("stale source hash");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 120_000);
