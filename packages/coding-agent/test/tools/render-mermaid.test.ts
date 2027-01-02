import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withTimeout } from "@gajae-code/utils";
import { ArtifactManager } from "../../src/session/artifacts";
import type { ToolSession } from "../../src/tools";
import { RenderMermaidTool } from "../../src/tools/render-mermaid";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");
}

describe("RenderMermaidTool", () => {
	it("returns a native-rendered Mermaid diagram", async () => {
		const tool = new RenderMermaidTool({} as ToolSession);
		const result = await tool.execute("render-mermaid-test", {
			mermaid: "flowchart TD\nA[Start] --> B[Stop]",
		});

		expect(result.content[0]?.type).toBe("text");
		if (result.content[0]?.type !== "text") throw new Error("expected text output");
		expect(result.content[0].text).toContain("Start");
		expect(result.content[0].text).toContain("Stop");
	});

	it("still saves and links a normal path-only Mermaid artifact", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mermaid-normal-"));
		const artifactPath = path.join(root, "0.render_mermaid.log");
		const allocateOutputArtifact = vi.fn(async () => ({ id: "0", path: artifactPath }));
		try {
			const result = await new RenderMermaidTool({ allocateOutputArtifact } as unknown as ToolSession).execute(
				"render-mermaid-normal",
				{ mermaid: "flowchart TD\nA[Start] --> B[Stop]" },
			);
			const text = textOf(result);
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			expect(text).toContain("Start");
			expect(text).toContain("Saved artifact: artifact://0");
			expect(result.details?.artifactId).toBe("0");
			const saved = await fs.readFile(artifactPath, "utf8");
			expect(saved).toContain("Start");
			expect(saved).toContain("Stop");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("saves a path-only Mermaid artifact that remains readable by artifact ID", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mermaid-lookup-"));
		const manager = new ArtifactManager(path.join(root, "artifacts"));
		try {
			const session = {
				allocateOutputArtifact: (toolType: string) => manager.allocatePath(toolType),
			} as unknown as ToolSession;
			const result = await new RenderMermaidTool(session).execute("render-mermaid-lookup", {
				mermaid: "flowchart TD\nA[Start] --> B[Stop]",
			});
			const artifactId = result.details?.artifactId;
			expect(artifactId).toBeDefined();
			expect(await manager.readRange(artifactId!)).toContain("Start");
			expect(await manager.getPath(artifactId!)).toBe(path.join(manager.dir, `${artifactId}.render_mermaid.log`));
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"keeps a failed path-only Mermaid save unreadable by artifact ID without exposing the victim",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mermaid-fail-lookup-"));
			const manager = new ArtifactManager(path.join(root, "artifacts"));
			const victim = path.join(root, "victim.txt");
			await fs.writeFile(victim, "SECRET-VICTIM", { mode: 0o600 });
			let failedId = "";
			try {
				const session = {
					allocateOutputArtifact: async (toolType: string) => {
						const allocated = await manager.allocatePath(toolType);
						failedId = allocated.id;
						if (allocated.path) await fs.symlink(victim, allocated.path);
						return allocated;
					},
				} as unknown as ToolSession;
				const result = await new RenderMermaidTool(session).execute("render-mermaid-fail-lookup", {
					mermaid: "flowchart TD\nA[Start] --> B[Stop]",
				});
				expect(result.details?.artifactId).toBeUndefined();
				expect(textOf(result)).toContain("Artifact storage failed: no artifact reference is available");
				expect(textOf(result)).not.toContain("artifact://");
				expect(await fs.readFile(victim, "utf8")).toBe("SECRET-VICTIM");
				await expect(manager.readRange(failedId)).rejects.toThrow();
				const readError = await manager.readRange(failedId).then(
					value => value,
					error => (error instanceof Error ? error.message : String(error)),
				);
				expect(readError).not.toBe("SECRET-VICTIM");
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);

	it("leaves a late path-only Mermaid save unreadable by artifact ID after a session switch", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mermaid-late-lookup-"));
		const manager = new ArtifactManager(path.join(root, "artifacts"));
		let ownerToken = Symbol("lookup-owner-a");
		let sessionFile = path.join(root, "owner-a.jsonl");
		let sessionId = "lookup-owner-a";
		let generation = 1;
		const gate = Promise.withResolvers<void>();
		const allocatedReady = Promise.withResolvers<{ id: string; path?: string }>();
		const allocateOutputArtifact = vi.fn(async (toolType: string) => {
			const allocated = await manager.allocatePath(toolType);
			allocatedReady.resolve(allocated);
			await gate.promise;
			return allocated;
		});
		const session = {
			getArtifactOwnerToken: () => ownerToken,
			getSessionFile: () => sessionFile,
			getSessionId: () => sessionId,
			getSessionIdentityGeneration: () => generation,
			allocateOutputArtifact,
		} as unknown as ToolSession;
		const run = new RenderMermaidTool(session).execute("render-mermaid-late-lookup", {
			mermaid: "flowchart TD\nA[Start] --> B[Stop]",
		});
		try {
			const allocated = await allocatedReady.promise;
			const result = await withTimeout(run, 3_000, "render_mermaid late lookup blocked");
			expect(result.details?.artifactId).toBeUndefined();
			expect(textOf(result)).toContain("save timed out after 1000ms; no artifact reference is available");
			ownerToken = Symbol("lookup-owner-b");
			sessionFile = path.join(root, "owner-b.jsonl");
			sessionId = "lookup-owner-b";
			generation += 1;
			gate.resolve();
			await Bun.sleep(1);
			await expect(manager.readRange(allocated.id)).rejects.toThrow(/not found/);
			expect(JSON.stringify(result)).not.toContain("artifact://");
		} finally {
			gate.resolve();
			await run.catch(() => undefined);
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("bounds a save that never settles and keeps the diagram", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mermaid-stall-"));
		const artifactPath = path.join(root, "0.render_mermaid.log");
		const stalled = Promise.withResolvers<{ id?: string; path?: string }>();
		const allocateOutputArtifact = vi.fn(() => stalled.promise);
		const session = { allocateOutputArtifact } as unknown as ToolSession;
		const run = new RenderMermaidTool(session).execute("render-mermaid-stall", {
			mermaid: "flowchart TD\nA[Start] --> B[Stop]",
		});
		try {
			const begin = Date.now();
			const result = await withTimeout(run, 3_000, "render_mermaid save blocked");
			expect(Date.now() - begin).toBeGreaterThanOrEqual(900);
			expect(allocateOutputArtifact).toHaveBeenCalledTimes(1);
			const text = textOf(result);
			expect(text).toContain("Start");
			expect(text).toContain("Stop");
			expect(text).toContain(
				"Artifact storage failed: save timed out after 1000ms; no artifact reference is available",
			);
			expect(text).not.toContain("artifact://");
			expect(result.details?.artifactId).toBeUndefined();
		} finally {
			stalled.resolve({ id: "late", path: artifactPath });
			await run.catch(() => undefined);
			await Bun.sleep(1);
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")("reports a failed publication without private details", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mermaid-fail-"));
		const victim = path.join(root, "victim.txt");
		const artifactPath = path.join(root, "0.render_mermaid.log");
		await fs.writeFile(victim, "SECRET-VICTIM", { mode: 0o600 });
		await fs.symlink(victim, artifactPath);
		const session = {
			allocateOutputArtifact: async () => ({ id: "0", path: artifactPath }),
		} as unknown as ToolSession;
		try {
			const result = await new RenderMermaidTool(session).execute("render-mermaid-fail", {
				mermaid: "flowchart TD\nA[Start] --> B[Stop]",
			});
			const text = textOf(result);
			expect(text).toContain("Artifact storage failed: no artifact reference is available");
			expect(text).not.toContain("artifact://");
			expect(text).not.toContain("symlink");
			expect(text).not.toContain(victim);
			expect(result.details?.artifactId).toBeUndefined();
			expect(await fs.readFile(victim, "utf8")).toBe("SECRET-VICTIM");
			expect((await fs.lstat(artifactPath)).isSymbolicLink()).toBe(true);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("does not link a save that finishes late after the session was switched", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-mermaid-late-"));
		const artifactPath = path.join(root, "0.render_mermaid.log");
		let ownerToken = Symbol("owner-a");
		let sessionFile = path.join(root, "owner-a.jsonl");
		let sessionId = "owner-a";
		let generation = 1;
		const session = {
			getArtifactOwnerToken: () => ownerToken,
			getSessionFile: () => sessionFile,
			getSessionId: () => sessionId,
			getSessionIdentityGeneration: () => generation,
			allocateOutputArtifact: async () => ({ id: "0", path: artifactPath }),
		} as unknown as ToolSession;
		const boundary = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let paused = false;
		const originalLstat = fs.lstat.bind(fs);
		const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
			if (!paused && String(args[0]) === artifactPath) {
				paused = true;
				boundary.resolve();
				await release.promise;
			}
			return originalLstat(...args);
		}) as typeof fs.lstat);
		try {
			const run = new RenderMermaidTool(session).execute("render-mermaid-late", {
				mermaid: "flowchart TD\nA[Start] --> B[Stop]",
			});
			const result = await withTimeout(run, 3_000, "render_mermaid late save blocked");
			await boundary.promise;
			const snapshot = JSON.stringify(result);
			expect(textOf(result)).toContain("save timed out after 1000ms; no artifact reference is available");
			expect(result.details?.artifactId).toBeUndefined();

			ownerToken = Symbol("owner-b");
			sessionFile = path.join(root, "owner-b.jsonl");
			sessionId = "owner-b";
			generation += 1;
			release.resolve();
			for (let attempt = 0; attempt < 200; attempt += 1) {
				if ((await fs.readdir(root)).length === 0) break;
				await Bun.sleep(5);
			}
			expect(JSON.stringify(result)).toBe(snapshot);
			expect(textOf(result)).not.toContain("artifact://");
			await expect(fs.lstat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await fs.readdir(root)).toEqual([]);
		} finally {
			release.resolve();
			lstatSpy.mockRestore();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
