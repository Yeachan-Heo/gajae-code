import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InternalUrlRouter } from "@gajae-code/coding-agent/internal-urls";
import type { ResolveContext } from "@gajae-code/coding-agent/internal-urls/types";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { ArtifactManager } from "@gajae-code/coding-agent/session/artifacts";

let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-artifact-scope-"));
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
});

afterEach(async () => {
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	await fs.rm(tempDir, { recursive: true, force: true });
});

function contextFor(artifactsDir: string, authorizedArtifactsDirs: readonly string[] = []): ResolveContext {
	return {
		cwd: tempDir,
		getArtifactsDir: () => artifactsDir,
		getAuthorizedArtifactsDirs: () => authorizedArtifactsDirs,
	};
}

async function writeAgentOutput(artifactsDir: string, id: string, content: string): Promise<void> {
	await fs.mkdir(artifactsDir, { recursive: true });
	const outputPath = path.join(artifactsDir, `${id}.md`);
	const bytes = Buffer.byteLength(content, "utf8");
	await Bun.write(outputPath, content);
	await Bun.write(
		`${outputPath}.meta.json`,
		JSON.stringify(
			{
				id,
				kind: "agent-output",
				sizeBytes: bytes,
				lineCount: content.split("\n").length,
				sha256: createHash("sha256").update(content).digest("hex"),
				createdAt: "2026-06-05T00:00:00.000Z",
			},
			null,
		),
	);
}

async function writeArtifact(artifactsDir: string, id: string, content: string): Promise<void> {
	await fs.mkdir(artifactsDir, { recursive: true });
	await Bun.write(path.join(artifactsDir, `${id}.bash.log`), content);
}

function registerLiveSession(id: string, artifactsDir: string): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "main",
		session: null,
		sessionFile: `${artifactsDir}.jsonl`,
		status: "running",
	});
}

describe("agent:// and artifact:// session scoping", () => {
	it("matches exact numeric spellings across suffixes without exposing metadata or claims", async () => {
		const manager = new ArtifactManager(tempDir);
		const router = InternalUrlRouter.instance();
		const context = contextFor(tempDir);
		await Bun.write(path.join(tempDir, "0.log"), "zero");
		await Bun.write(path.join(tempDir, "0.log.meta.json"), "metadata");
		await Bun.write(path.join(tempDir, "00.custom.output"), "padded");
		await Bun.write(path.join(tempDir, "1.meta.json"), "orphan");
		await Bun.write(path.join(tempDir, ".artifact-id-2"), "claim");

		for (const [id, content] of Object.entries({ "0": "zero", "00": "padded" })) {
			await expect(manager.readRange(id)).resolves.toBe(content);
			await expect(router.resolve(`artifact://${id}`, context)).resolves.toMatchObject({ content });
		}
		for (const id of ["1", "2"]) {
			await expect(manager.getPath(id)).resolves.toBeNull();
			await expect(router.resolve(`artifact://${id}`, context)).rejects.toThrow(`artifact://${id} not found`);
		}
	});

	it("rejects duplicate IDs within one directory in both lookup paths", async () => {
		await writeArtifact(tempDir, "5", "first");
		await Bun.write(path.join(tempDir, "5.log"), "second");
		await expect(new ArtifactManager(tempDir).getPath("5")).rejects.toThrow("artifact://5 ambiguous id");
		await expect(InternalUrlRouter.instance().resolve("artifact://5", contextFor(tempDir))).rejects.toThrow(
			"artifact://5 ambiguous id in authorized artifacts",
		);
	});

	it("rejects duplicate IDs across authorized roots regardless of suffix", async () => {
		const child = path.join(tempDir, "child");
		await writeArtifact(child, "5", "child");
		await Bun.write(path.join(tempDir, "5.log"), "parent");
		await expect(InternalUrlRouter.instance().resolve("artifact://5", contextFor(tempDir, [child]))).rejects.toThrow(
			"artifact://5 ambiguous id in authorized artifacts",
		);
	});

	it("does not resolve agent:// or artifact:// from unrelated live sessions", async () => {
		const sessionA = path.join(tempDir, "session-a");
		const sessionB = path.join(tempDir, "session-b");
		await writeAgentOutput(sessionA, "0-A", "session A output");
		await writeAgentOutput(sessionB, "0-B", "session B secret");
		await writeArtifact(sessionA, "0", "session A artifact");
		await writeArtifact(sessionB, "1", "session B secret artifact");
		registerLiveSession("live-a", sessionA);
		registerLiveSession("live-b", sessionB);

		const router = InternalUrlRouter.instance();
		await expect(router.resolve("agent://0-A", contextFor(sessionA))).resolves.toMatchObject({
			content: "session A output",
		});
		await expect(router.resolve("artifact://0", contextFor(sessionA))).resolves.toMatchObject({
			content: "session A artifact",
		});

		await expect(router.resolve("agent://0-B", contextFor(sessionA))).rejects.toThrow("agent://0-B not found");
		await expect(router.resolve("artifact://1", contextFor(sessionA))).rejects.toThrow("artifact://1 not found");
	});

	it("allows explicitly authorized parent/child tree artifacts in both directions", async () => {
		const parentDir = path.join(tempDir, "parent");
		const childDir = path.join(tempDir, "child");
		await writeAgentOutput(parentDir, "0-Parent", "parent output");
		await writeAgentOutput(childDir, "0-Child", "child output");
		await writeArtifact(parentDir, "0", "parent artifact");
		await writeArtifact(childDir, "1", "child artifact");

		const router = InternalUrlRouter.instance();
		await expect(router.resolve("agent://0-Child", contextFor(parentDir, [childDir]))).resolves.toMatchObject({
			content: "child output",
		});
		await expect(router.resolve("artifact://1", contextFor(parentDir, [childDir]))).resolves.toMatchObject({
			content: "child artifact",
		});
		await expect(router.resolve("agent://0-Parent", contextFor(childDir, [parentDir]))).resolves.toMatchObject({
			content: "parent output",
		});
		await expect(router.resolve("artifact://0", contextFor(childDir, [parentDir]))).resolves.toMatchObject({
			content: "parent artifact",
		});
	});

	it("fails closed without context and does not enumerate scoped IDs", async () => {
		const sessionA = path.join(tempDir, "session-a");
		const sessionB = path.join(tempDir, "session-b");
		await writeAgentOutput(sessionA, "0-A", "session A output");
		await writeAgentOutput(sessionB, "0-B", "session B output");
		await writeArtifact(sessionA, "0", "session A artifact");
		await writeArtifact(sessionB, "1", "session B artifact");
		registerLiveSession("live-a", sessionA);
		registerLiveSession("live-b", sessionB);

		const router = InternalUrlRouter.instance();
		await expect(router.resolve("agent://0-A")).rejects.toThrow("No session - agent outputs unavailable");
		await expect(router.resolve("artifact://0")).rejects.toThrow("No session - artifacts unavailable");

		try {
			await router.resolve("agent://missing", contextFor(sessionA));
			expect.unreachable("agent://missing should reject");
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			expect(message).toBe("agent://missing not found");
			expect(message).not.toContain("0-A");
			expect(message).not.toContain("0-B");
			expect(message).not.toContain("Available");
		}

		try {
			await router.resolve("artifact://9", contextFor(sessionA));
			expect.unreachable("artifact://9 should reject");
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			expect(message).toBe("artifact://9 not found");
			expect(message).not.toContain("0");
			expect(message).not.toContain("1");
			expect(message).not.toContain("Available");
		}
	});

	it("does not treat a missing agent:// metadata sidecar as authorization", async () => {
		const sessionA = path.join(tempDir, "session-a");
		await fs.mkdir(sessionA, { recursive: true });
		await Bun.write(path.join(sessionA, "0-NoMeta.md"), "sidecar-free content");

		await expect(InternalUrlRouter.instance().resolve("agent://0-NoMeta", contextFor(sessionA))).rejects.toThrow(
			"agent://0-NoMeta missing metadata",
		);
	});
});
