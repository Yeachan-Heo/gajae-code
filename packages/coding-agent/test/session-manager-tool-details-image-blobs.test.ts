import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";

const tempDirs: string[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await fs.promises.rm(dir, { recursive: true, force: true });
});

function imageBase64(label: string, bytes = 512 * 1024): string {
	return Buffer.from(`${label}:`.repeat(Math.ceil(bytes / (label.length + 1)))).toString("base64");
}

describe("SessionManager tool-result details images", () => {
	it("persists renderer-only MCP rawContent images as blob refs and restores them on resume", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-details-images-"));
		tempDirs.push(root);
		const sm = SessionManager.create(root, path.join(root, "sessions"));
		const images: string[] = [];
		for (let index = 0; index < 9; index++) {
			const rawContent = Array.from({ length: 4 }, (_, n) => {
				const data = imageBase64(`result-${index}-image-${n}`);
				images.push(data);
				return { type: "image", data, mimeType: "image/png" };
			});
			sm.appendMessage({
				role: "toolResult",
				toolCallId: `call-${index}`,
				toolName: "mcp_screenshot",
				content: [{ type: "text", text: `result ${index}` }],
				details: { rawContent },
				isError: false,
				timestamp: Date.now() + index,
			});
		}
		await sm.ensureOnDisk();
		await sm.flush();
		const sessionFile = sm.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		await sm.close();

		const persisted = await Bun.file(sessionFile).text();
		const rawBytes = images.reduce((sum, data) => sum + data.length, 0);
		for (const data of images) expect(persisted).not.toContain(data);
		expect(persisted).toContain("blob:sha256:");
		expect(persisted.length).toBeLessThan(rawBytes / 20);

		const reopened = await SessionManager.open(sessionFile);
		try {
			const restored = reopened
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" && entry.message.role === "toolResult"
						? ((entry.message.details as { rawContent: Array<{ data: string }> }).rawContent ?? [])
						: [],
				)
				.map(block => block.data);
			expect(restored).toEqual(images);
		} finally {
			await reopened.close();
		}
	});
});
