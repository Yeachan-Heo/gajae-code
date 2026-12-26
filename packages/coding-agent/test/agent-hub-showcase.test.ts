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
		const manifestPath = path.join(root, "manifest.json");
		const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
		expect(await fs.readFile(sentinel, "utf8")).toBe("unrelated");
		expect(manifest.entries).toHaveLength(AGENT_HUB_SHOWCASE_ENTRIES.length);
		const verify = Bun.spawn(["bun", "packages/coding-agent/scripts/verify-agent-hub-showcase.ts", "--out", root], {
			cwd: REPOSITORY_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await verify.exited).toBe(0);

		// A retained capture whose recorded attach-source digest no longer matches
		// current source bytes must fail even when every artifact hash still matches.
		const retained = manifest.entries[0] as {
			metadata_path: string;
			files: Array<{ path: string; sha256: string; byte_length: number }>;
		};
		const metadataPath = path.join(root, retained.metadata_path);
		const metadata = JSON.parse(await fs.readFile(metadataPath, "utf8"));
		metadata.hashes.source[ATTACH_SOURCE_PATH] = "0".repeat(64);
		const metadataContent = `${JSON.stringify(metadata, null, 2)}\n`;
		await Bun.write(metadataPath, metadataContent);
		const metadataFile = retained.files.find(file => file.path === retained.metadata_path);
		expect(metadataFile).toBeDefined();
		metadataFile!.sha256 = sha256(metadataContent);
		metadataFile!.byte_length = Buffer.byteLength(metadataContent);
		await Bun.write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
		const stale = Bun.spawn(["bun", "packages/coding-agent/scripts/verify-agent-hub-showcase.ts", "--out", root], {
			cwd: REPOSITORY_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		const staleExit = await stale.exited;
		const staleError = await new Response(stale.stderr).text();
		expect(staleExit).not.toBe(0);
		expect(staleError).toContain("stale source hash");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 120_000);
