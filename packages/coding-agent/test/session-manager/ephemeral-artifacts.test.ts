import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { InternalUrlRouter } from "../../src/internal-urls";
import { CURRENT_SESSION_VERSION } from "../../src/sdk/session-readonly/format";
import { ArtifactManager } from "../../src/session/artifacts";
import { MemoryBlobStore } from "../../src/session/blob-store";
import { SessionManager, SessionManagerTestHooks } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";

async function pathExists(target: string): Promise<boolean> {
	return fs.stat(target).then(
		() => true,
		() => false,
	);
}

async function waitForPathRemoval(target: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (!(await pathExists(target))) return;
		await Bun.sleep(5);
	}
}

describe("non-persistent session artifacts", () => {
	it("writes artifacts to a lazily created temp directory and reads them back from disk", async () => {
		const session = SessionManager.inMemory();
		expect(session.getArtifactManager()).toBeNull();

		const content = "full tool output that must not be retained in memory";
		const id = await session.saveArtifact(content, "bash");
		expect(id).toBe("0");

		const artifactPath = await session.getArtifactPath(id!);
		expect(artifactPath).toBeTruthy();
		expect(path.dirname(path.dirname(artifactPath!))).toBe(path.resolve(os.tmpdir()));
		expect(path.basename(path.dirname(artifactPath!))).toStartWith("gjc-session-artifacts-");
		expect(await Bun.file(artifactPath!).text()).toBe(content);

		// The store is exposed so artifact:// authorization can reach the same root.
		const manager = session.getArtifactManager();
		expect(manager).toBeTruthy();
		expect(path.resolve(manager!.dir)).toBe(path.resolve(path.dirname(artifactPath!)));

		const second = await session.saveArtifact("second", "bash");
		expect(second).toBe("1");
		expect(path.dirname((await session.getArtifactPath(second!))!)).toBe(manager!.dir);

		await session.close();
		expect(await pathExists(manager!.dir)).toBe(false);
	});

	it("allocates one shared temp directory under concurrent saves", async () => {
		const session = SessionManager.inMemory();
		const ids = await Promise.all(
			Array.from({ length: 8 }, (_, index) => session.saveArtifact(`payload ${index}`, "bash")),
		);
		expect(new Set(ids).size).toBe(8);

		const paths = await Promise.all(ids.map(async id => await session.getArtifactPath(id!)));
		expect(new Set(paths.map(p => path.dirname(p!))).size).toBe(1);
		expect(await Bun.file(paths[0]!).text()).toStartWith("payload ");

		const root = session.getArtifactManager()!.dir;
		await session.close();
		expect(await pathExists(root)).toBe(false);
	});

	it("claims unique numeric IDs across managers sharing one root and resolves each URI exactly", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-artifact-shared-root-"));
		try {
			const first = new ArtifactManager(root);
			const second = new ArtifactManager(root);

			// Initialize both counters against the same artifact-free root before either
			// manager claims an ID. The pre-fix implementation then deterministically
			// published both tool types under numeric ID 0.
			await first.replaceNamed("first.seed", "first");
			await second.replaceNamed("second.seed", "second");

			const firstId = await first.save("first manager payload", "bash");
			const secondId = await second.save("second manager payload", "read");
			expect(firstId).toBe("0");
			expect(secondId).toBe("1");

			const context = {
				cwd: root,
				getArtifactsDir: () => root,
				getAuthorizedArtifactsDirs: () => [root],
			};
			const firstResolved = await InternalUrlRouter.instance().resolve(`artifact://${firstId}`, context);
			const secondResolved = await InternalUrlRouter.instance().resolve(`artifact://${secondId}`, context);
			expect(firstResolved.content).toBe("first manager payload");
			expect(secondResolved.content).toBe("second manager payload");
			expect(firstResolved.sourcePath).toBe(path.join(root, "0.bash.log"));
			expect(secondResolved.sourcePath).toBe(path.join(root, "1.read.log"));
		} finally {
			InternalUrlRouter.resetForTests();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("rejects unsafe scanned numeric IDs without retrying forever", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-artifact-unsafe-id-"));
		try {
			await Bun.write(path.join(root, ".artifact-id-9007199254740992"), "");
			const manager = new ArtifactManager(root);
			const outcome = await Promise.race([
				manager.save("must not publish", "bash").then(
					() => new Error("unsafe artifact ID unexpectedly published"),
					error => error,
				),
				Bun.sleep(250).then(() => new Error("unsafe artifact ID allocation timed out")),
			]);
			expect(outcome).toBeInstanceOf(Error);
			expect((outcome as Error).message).toBe("artifact_id_out_of_range");
			expect((await fs.readdir(root)).sort()).toEqual([".artifact-id-9007199254740992"]);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("retires predecessor artifacts only after an existing-session transition commits", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-existing-session-artifacts-"));
		const predecessor = SessionManager.inMemory(cwd, new FileSessionStorage());
		try {
			const targetFile = path.join(cwd, "existing-populated.jsonl");
			const targetSessionId = "existing-populated-session";
			const targetMessageId = "existing-message";
			await Bun.write(
				targetFile,
				`${JSON.stringify({
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: targetSessionId,
					timestamp: "2026-08-04T00:00:00.000Z",
					cwd,
				})}\n${JSON.stringify({
					type: "message",
					id: targetMessageId,
					parentId: null,
					timestamp: "2026-08-04T00:00:01.000Z",
					message: { role: "user", content: "persisted resume target", timestamp: 1 },
				})}\n`,
			);

			expect(await predecessor.saveArtifact("predecessor zero", "bash")).toBe("0");
			expect(await predecessor.saveArtifact("predecessor one", "read")).toBe("1");
			const predecessorManager = predecessor.getArtifactManager()!;
			const predecessorRoot = predecessorManager.dir;
			expect((await fs.readdir(predecessorRoot)).sort()).toEqual([
				".artifact-id-0",
				".artifact-id-1",
				"0.bash.log",
				"1.read.log",
			]);

			SessionManagerTestHooks.beforeResidentTransitionIndexBuild = () => {
				throw new Error("injected existing-session transition failure");
			};
			await expect(predecessor.setSessionFile(targetFile!)).rejects.toThrow(
				"injected existing-session transition failure",
			);
			expect(predecessor.getArtifactManager()).toBe(predecessorManager);
			expect(await pathExists(predecessorRoot)).toBe(true);
			expect(await predecessor.getArtifactPath("0")).toBe(path.join(predecessorRoot, "0.bash.log"));

			SessionManagerTestHooks.beforeResidentTransitionIndexBuild = undefined;
			await predecessor.setSessionFile(targetFile!);
			await waitForPathRemoval(predecessorRoot);
			expect(await pathExists(predecessorRoot)).toBe(false);
			expect(predecessor.getSessionId()).toBe(targetSessionId);
			expect(predecessor.getEntry(targetMessageId)).toMatchObject({
				type: "message",
				message: { content: "persisted resume target" },
			});

			const resumedManager = predecessor.getArtifactManager();
			expect(resumedManager).not.toBe(predecessorManager);
			expect(resumedManager?.dir).toBe(targetFile!.slice(0, -6));
			expect(predecessor.isArtifactManagerAuthorized(resumedManager!)).toBe(true);
			expect(await predecessor.saveArtifact("resumed artifact", "bash")).toBe("0");
			expect(await Bun.file(path.join(resumedManager!.dir, "0.bash.log")).text()).toBe("resumed artifact");
		} finally {
			SessionManagerTestHooks.beforeResidentTransitionIndexBuild = undefined;
			await predecessor.close();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("refuses predecessor artifact and transcript publication while a staged transcript adoption is delayed", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-staged-transcript-adoption-"));
		const destination = SessionManager.explicitDestination(cwd);
		const predecessor = SessionManager.create(cwd, destination);
		const gate = Promise.withResolvers<void>();
		let switching: Promise<void> | undefined;
		try {
			predecessor.setSessionMemoryMode("enabled");
			predecessor.appendMessage({ role: "user", content: "predecessor transcript", timestamp: 1 });
			await predecessor.ensureOnDisk();
			const predecessorFile = predecessor.getSessionFile();
			if (!predecessorFile) throw new Error("Expected predecessor transcript");
			const predecessorId = predecessor.getSessionId();
			const generation = predecessor.getSessionIdentityGeneration();
			const predecessorManager = predecessor.getArtifactManager();
			if (!predecessorManager) throw new Error("Expected predecessor artifact manager");
			expect(await predecessor.saveArtifact("predecessor artifact", "bash")).toBe("0");
			const publication = predecessor.captureArtifactPublication();
			const predecessorBytes = await Bun.file(predecessorFile).text();

			const target = SessionManager.create(cwd, destination);
			target.appendMessage({ role: "user", content: "prefix", timestamp: 1 });
			const kept = target.appendMessage({ role: "user", content: "staged target", timestamp: 2 });
			target.appendCompaction("summary", undefined, kept, 1);
			await target.ensureOnDisk();
			await target.flush();
			const targetSessionId = target.getSessionId();
			const targetFile = target.getSessionFile();
			await target.close();
			if (!targetFile) throw new Error("Missing staged transcript");
			const targetArtifactDir = targetFile.slice(0, -6);
			const targetArtifactPath = path.join(targetArtifactDir, "0.bash.log");
			const targetBytes = await Bun.file(targetFile).text();

			SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 1;
			const entered = Promise.withResolvers<void>();
			SessionManagerTestHooks.beforeStagedTranscriptAdoptionCommit = async filePath => {
				if (filePath !== targetFile) return;
				entered.resolve();
				await gate.promise;
			};
			switching = predecessor.setSessionFile(targetFile);
			await Promise.race([
				entered.promise,
				switching.then(() => {
					throw new Error(`Expected bounded adoption: ${JSON.stringify(predecessor.getSessionMemoryStats())}`);
				}),
			]);

			expect(predecessor.hasStagedTranscriptAdoption()).toBe(true);
			expect(predecessor.getSessionFile()).toBe(targetFile);
			expect(predecessor.getSessionId()).toBe(predecessorId);
			expect(predecessor.getSessionIdentityGeneration()).toBe(generation);
			expect(predecessor.getArtifactManager()).toBeNull();
			expect(predecessor.getArtifactsDir()).toBeNull();
			expect(predecessor.isArtifactManagerAuthorized(predecessorManager)).toBe(false);
			expect(await pathExists(targetArtifactPath)).toBe(false);
			await expect(predecessor.saveArtifact("late predecessor artifact", "bash")).rejects.toThrow(
				/staged transcript adoption/,
			);
			await expect(predecessor.allocateArtifactPath("bash")).rejects.toThrow(/staged transcript adoption/);
			expect(() => predecessor.captureArtifactPublication()).toThrow(/staged transcript adoption/);
			expect(() =>
				predecessor.appendMessage({ role: "user", content: "late predecessor append", timestamp: 3 }),
			).toThrow(/staged transcript adoption/);
			await expect(predecessor.ensureOnDisk()).rejects.toThrow(/staged transcript adoption/);
			await expect(publication("late predecessor publication", "bash")).rejects.toThrow(
				/staged transcript adoption/,
			);
			expect(await Bun.file(predecessorFile).text()).toBe(predecessorBytes);
			expect(await Bun.file(targetFile).text()).toBe(targetBytes);
			expect(await pathExists(targetArtifactPath)).toBe(false);

			gate.resolve();
			await switching;
			switching = undefined;

			expect(predecessor.hasStagedTranscriptAdoption()).toBe(false);
			expect(predecessor.getSessionId()).toBe(targetSessionId);
			expect(predecessor.getSessionFile()).toBe(targetFile);
			expect(predecessor.getSessionIdentityGeneration()).toBe(generation + 1);
			expect(predecessor.getArtifactsDir()).toBe(targetArtifactDir);
			await expect(publication("post-switch predecessor publication", "bash")).rejects.toThrow(
				/no longer authorized/,
			);
			expect(await predecessor.saveArtifact("target artifact", "bash")).toBe("0");
			expect(await predecessor.getArtifactPath("0")).toBe(targetArtifactPath);
			expect(await Bun.file(targetArtifactPath).text()).toBe("target artifact");
		} finally {
			gate.resolve();
			await switching?.catch(() => {});
			SessionManagerTestHooks.beforeStagedTranscriptAdoptionCommit = undefined;
			SessionManagerTestHooks.eagerHydrationMaxBytesOverride = undefined;
			await predecessor.close().catch(() => {});
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("removes its ephemeral root on terminal closeStrict", async () => {
		const session = SessionManager.inMemory();
		await session.saveArtifact("terminal", "bash");
		const root = session.getArtifactManager()!.dir;

		expect(await session.closeStrict()).toEqual({ kind: "closed" });
		expect(await pathExists(root)).toBe(false);
	});

	it("preserves the restored live session artifacts when a fresh transition fails", async () => {
		const session = SessionManager.inMemory();
		const id = await session.saveArtifact("live predecessor artifact", "bash");
		const manager = session.getArtifactManager()!;
		const root = manager.dir;
		const artifactPath = await session.getArtifactPath(id!);
		const prepared = await session.prepareNewSession();
		session.appendPreparedCustomMessageEntry(prepared, "large", "x".repeat(2 * 1024 * 1024), true);
		const putSync = spyOn(MemoryBlobStore.prototype, "putSync").mockImplementation(() => {
			throw new Error("injected fresh transition failure");
		});
		try {
			expect(() => session.commitPreparedNewSession(prepared)).toThrow("injected fresh transition failure");
		} finally {
			putSync.mockRestore();
		}

		expect(session.getArtifactManager()).toBe(manager);
		expect(await Bun.file(artifactPath!).text()).toBe("live predecessor artifact");
		expect(await pathExists(root)).toBe(true);

		await session.discardPreparedNewSession(prepared);
		await session.close();
		expect(await pathExists(root)).toBe(false);
	});
	it("prefers the session artifact directory when the session is persisted", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-ephemeral-artifacts-"));
		try {
			const session = SessionManager.create(cwd, cwd);
			const id = await session.saveArtifact("persisted", "bash");
			const sessionFile = session.getSessionFile();
			expect(sessionFile).toBeTruthy();
			expect(await session.getArtifactPath(id!)).toBe(path.join(sessionFile!.slice(0, -6), `${id}.bash.log`));
			expect(session.getArtifactManager()!.dir).toBe(sessionFile!.slice(0, -6));
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});
});
