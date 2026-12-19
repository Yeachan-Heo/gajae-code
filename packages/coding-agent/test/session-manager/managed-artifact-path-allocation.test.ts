import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools";
import { RenderMermaidTool } from "../../src/tools/render-mermaid";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function managedSession(): Promise<SessionManager> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-managed-artifact-path-"));
	roots.push(root);
	const session = SessionManager.create(root, SessionManager.managedDestination(root, root));
	session.appendMessage({ role: "user", content: "managed transcript", timestamp: 1 });
	await session.ensureOnDisk();
	return session;
}

function mermaidTool(allocateOutputArtifact: ToolSession["allocateOutputArtifact"]): RenderMermaidTool {
	return new RenderMermaidTool({ allocateOutputArtifact } as ToolSession);
}

function idClaims(dir: string): string[] {
	return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.startsWith(".artifact-id-")) : [];
}

describe("artifact path allocation for managed sessions", () => {
	it("reserves no artifact id when no writable path can be returned", async () => {
		const session = await managedSession();
		try {
			const dir = session.getArtifactManager()?.dir;
			if (!dir) throw new Error("Expected a managed artifact manager");

			expect(await session.allocateArtifactPath("render_mermaid")).toEqual({});
			expect(idClaims(dir)).toEqual([]);

			// The next saved artifact takes the first id: nothing was consumed above.
			const saved = await session.saveArtifact("saved output", "bash");
			expect(saved).toBe("0");
			expect(idClaims(dir)).toEqual([".artifact-id-0"]);
		} finally {
			await session.close();
		}
		// Returning nothing is not a bypass of the closed-session guard.
		await expect(session.allocateArtifactPath("render_mermaid")).rejects.toThrow();
	});

	it("does not cite an artifact render_mermaid could not write", async () => {
		const session = await managedSession();
		try {
			const tool = mermaidTool(toolType => session.allocateArtifactPath(toolType));
			const result = await tool.execute("render-mermaid-managed", { mermaid: "flowchart TD\nA --> B" });

			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			expect(text).not.toContain("artifact://");
			expect(result.details?.artifactId).toBeUndefined();
		} finally {
			await session.close();
		}
	});

	it("render_mermaid cites no artifact for an id that came without a path", async () => {
		const tool = mermaidTool(async () => ({ id: "7" }));
		const result = await tool.execute("render-mermaid-id-only", { mermaid: "flowchart TD\nA --> B" });

		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).not.toContain("artifact://");
		expect(result.details?.artifactId).toBeUndefined();
	});

	it("render_mermaid still saves and cites an artifact when given a writable path", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-mermaid-artifact-"));
		roots.push(root);
		const artifactPath = path.join(root, "3.render_mermaid.log");
		const tool = mermaidTool(async () => ({ id: "3", path: artifactPath }));
		const result = await tool.execute("render-mermaid-path", { mermaid: "flowchart TD\nA --> B" });

		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Saved artifact: artifact://3");
		expect(result.details?.artifactId).toBe("3");
		expect(fs.readFileSync(artifactPath, "utf8")).toContain("A");
	});
});
