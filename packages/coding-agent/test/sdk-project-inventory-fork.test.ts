import { describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getTerminalSessionsDir } from "@gajae-code/utils";
import {
	deleteEmbeddedFork,
	EmbeddedForkOutcomeUnknownError,
	forkEmbeddedSession,
	listEmbeddedProjectSessions,
	probeSessionOwners,
	SessionDeleteVerificationError,
	safeManagedCandidateSessionId,
} from "../src/sdk";
import { type SessionDestination, SessionManager } from "../src/session/session-manager";
import { FileSessionStorage, type SessionStorageWriterOpenOptions } from "../src/session/session-storage";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const tempDirs = trackTempDirs();
const TIMESTAMP = "2026-12-22T00:00:00.000Z";

async function closeManagerStrict(manager: SessionManager): Promise<void> {
	const outcome = await manager.closeStrict();
	if (outcome.kind !== "closed") throw outcome.error;
}

async function makeSyntheticProject(prefix: string): Promise<{ root: string; cwd: string; agentDir: string }> {
	const root = await tempDirs.mkdtemp(path.join(os.tmpdir(), prefix));
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	return { root, cwd, agentDir };
}

async function createPersistedSession(
	cwd: string,
	destination: SessionDestination,
	contents: readonly string[],
): Promise<{ id: string; file: string }> {
	const manager = SessionManager.create(cwd, destination);
	try {
		for (const [index, content] of contents.entries()) {
			manager.appendMessage({ role: "user", content, timestamp: index + 1 });
		}
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session file");
		return { id: manager.getSessionId(), file };
	} finally {
		await closeManagerStrict(manager);
	}
}

async function writeProjectTranscript(file: string, cwd: string, id: string): Promise<void> {
	await Bun.write(file, `${JSON.stringify({ type: "session", version: 5, id, timestamp: TIMESTAMP, cwd })}\n`);
}

interface SourceTranscript {
	id: string;
	file: string;
	rootId: string;
	mainId: string;
	sideId: string;
}

async function createBranchedSource(cwd: string, sourceDir: string): Promise<SourceTranscript> {
	await fs.mkdir(sourceDir, { recursive: true });
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(sourceDir));
	try {
		const rootId = manager.appendMessage({ role: "user", content: "shared root", timestamp: 1 });
		const mainId = manager.appendMessage({ role: "user", content: "main branch", timestamp: 2 });
		manager.branch(rootId);
		const sideId = manager.appendMessage({ role: "user", content: "inactive branch", timestamp: 3 });
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected source session file");
		return { id: manager.getSessionId(), file, rootId, mainId, sideId };
	} finally {
		await closeManagerStrict(manager);
	}
}

function expectForkedTranscript(forked: SessionManager, source: SourceTranscript): void {
	const forkFile = forked.getSessionFile();
	if (!forkFile) throw new Error("Expected forked session file");
	expect(forkFile).not.toBe(source.file);
	expect(forked.getSessionId()).not.toBe(source.id);

	const entries = forked.getEntries();
	const byId = new Map(entries.map(entry => [entry.id, entry]));
	expect(byId.get(source.rootId)?.parentId).toBeNull();
	expect(byId.get(source.mainId)?.parentId).toBe(source.rootId);
	expect(byId.get(source.sideId)?.parentId).toBe(source.rootId);
	const userContents = entries.flatMap(entry =>
		entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string"
			? [entry.message.content]
			: [],
	);
	expect(userContents.sort()).toEqual(["inactive branch", "main branch", "shared root"]);
}

async function expectForkAndClose(forked: SessionManager, source: SourceTranscript): Promise<string> {
	try {
		expectForkedTranscript(forked, source);
		return forked.getSessionId();
	} finally {
		await closeManagerStrict(forked);
	}
}

describe("listEmbeddedProjectSessions", () => {
	it("separates managed project inventory from an explicit directory without writing", async () => {
		const { root, cwd, agentDir } = await makeSyntheticProject("gjc-sdk-project-inventory-");
		const explicitDir = path.join(root, "explicit");
		await fs.mkdir(explicitDir, { recursive: true });

		const managedSession = await createPersistedSession(cwd, SessionManager.managedDestination(cwd, agentDir), [
			"managed session",
		]);
		const projectId = "project-session";
		const projectFile = path.join(cwd, ".gjc", "sessions", "project-scope", "project.jsonl");
		await writeProjectTranscript(projectFile, cwd, projectId);
		const localSession = await createPersistedSession(cwd, SessionManager.explicitDestination(explicitDir), [
			"explicit session",
		]);

		const inventory = await listEmbeddedProjectSessions({ cwd, agentDir, directory: explicitDir });
		expect(inventory.managed.map(session => session.id).sort()).toEqual([managedSession.id, projectId].sort());
		expect(inventory.local.map(session => session.id)).toEqual([localSession.id]);
		expect(inventory.local.map(session => session.path)).toEqual([localSession.file]);
		expect(inventory.managed.map(session => session.path)).not.toContain(localSession.file);
		expect(inventory.local.map(session => session.path)).not.toContain(managedSession.file);
		expect(inventory.local.map(session => session.path)).not.toContain(projectFile);

		const absentDirectory = path.join(root, "absent-explicit");
		const managedOnly = await listEmbeddedProjectSessions({ cwd, agentDir, directory: absentDirectory });
		expect(managedOnly.managed.map(session => session.id).sort()).toEqual([managedSession.id, projectId].sort());
		expect(managedOnly.local).toEqual([]);
		await expect(fs.access(absentDirectory)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rejects an empty agentDir before listing managed sessions", async () => {
		const { root, cwd, agentDir } = await makeSyntheticProject("gjc-sdk-project-inventory-empty-agent-");
		const explicitDir = path.join(root, "explicit");
		await fs.mkdir(explicitDir, { recursive: true });
		await createPersistedSession(cwd, SessionManager.managedDestination(cwd, agentDir), ["managed session"]);
		await expect(listEmbeddedProjectSessions({ cwd, agentDir: "", directory: explicitDir })).rejects.toThrow(
			"explicit agent directory",
		);
	});

	it("leaves nonexistent inventory paths unchanged when reading", async () => {
		const root = await tempDirs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-project-inventory-missing-"));
		const cwd = path.join(root, "project");
		await fs.mkdir(cwd);
		const missingCwd = path.join(root, "missing-project");
		const agentDir = path.join(root, "missing-agent");
		const directory = path.join(root, "missing-explicit");
		const before = (await fs.readdir(root)).sort();

		expect(await listEmbeddedProjectSessions({ cwd, agentDir, directory })).toEqual({
			managed: [],
			local: [],
		});
		expect(await listEmbeddedProjectSessions({ cwd: missingCwd, agentDir, directory })).toEqual({
			managed: [],
			local: [],
		});
		expect((await fs.readdir(root)).sort()).toEqual(before);
		expect(await fs.readdir(cwd)).toEqual([]);
		await expect(fs.access(agentDir)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.access(directory)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.access(missingCwd)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.access(path.join(cwd, ".gjc"))).rejects.toMatchObject({ code: "ENOENT" });
	});
});

describe("forkEmbeddedSession", () => {
	it("treats managed: false and managed: undefined as explicit directory destinations", async () => {
		const { root, cwd } = await makeSyntheticProject("gjc-sdk-project-fork-managed-flag-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));
		for (const managed of [false, undefined] as const) {
			const directory = path.join(root, managed === false ? "fork-false" : "fork-undefined");
			const fork = await forkEmbeddedSession({ file: source.file, cwd, directory, managed });
			try {
				expectForkedTranscript(fork, source);
			} finally {
				await closeManagerStrict(fork);
			}
		}
	});

	it("returns independent publication evidence at the final path and discards it across switches", async () => {
		const { root, cwd } = await makeSyntheticProject("gjc-sdk-fork-publication-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));
		const directory = path.join(root, "new-directory");
		const fork = await forkEmbeddedSession({ file: source.file, cwd, directory });
		try {
			const receipt = fork.getForkPublication();
			if (!receipt) throw new Error("Expected writer evidence");
			expect(receipt.file).toBe(fork.getSessionFile()!);
			expect(path.dirname(receipt.file)).toBe(directory);
			expect(receipt.sessionId).toBe(fork.getSessionId());
			const original = await fs.stat(receipt.file, { bigint: true });
			receipt.identity.ino += 1n;
			expect(fork.getForkPublication()?.identity.ino).toBe(original.ino);
			await fork.newSession();
			expect(fork.getForkPublication()).toBeUndefined();
			await fork.setSessionFile(receipt.file);
			expect(fork.getSessionId()).toBe(receipt.sessionId);
			expect(fork.getForkPublication()).toBeUndefined();
		} finally {
			await closeManagerStrict(fork);
		}
	});

	it.each([true, false])("rolls back only the original fork generation (managed=%s)", async managed => {
		const { root, cwd, agentDir } = await makeSyntheticProject("gjc-sdk-rollback-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));
		const original = await Bun.file(source.file).text();
		for (const replace of [false, true]) {
			const fork = await forkEmbeddedSession({
				file: source.file,
				cwd,
				...(managed ? { managed: true as const, agentDir } : { directory: path.join(root, "forks") }),
			});
			const receipt = fork.getForkPublication();
			await closeManagerStrict(fork);
			if (!receipt) throw new Error("Missing fork receipt");
			expect(safeManagedCandidateSessionId(receipt.sessionId)).toBe(receipt.sessionId);
			const contents = await Bun.file(receipt.file).text();
			const artifact = path.join(receipt.file.slice(0, -6), "keep");
			await Bun.write(artifact, "payload");
			if (replace) {
				await Bun.write(`${receipt.file}.new`, contents);
				await fs.rename(`${receipt.file}.new`, receipt.file);
				const refusal = await deleteEmbeddedFork(receipt, { surface: "app" }).catch((error: unknown) => error);
				expect(refusal).toBeInstanceOf(SessionDeleteVerificationError);
				expect(refusal).toMatchObject({ kind: "identity" });
				expect(await Bun.file(receipt.file).text()).toBe(contents);
				expect(await Bun.file(artifact).text()).toBe("payload");
			} else {
				await deleteEmbeddedFork(receipt, { surface: "app" });
				expect(await Bun.file(receipt.file).exists()).toBe(false);
				expect(await Bun.file(artifact).exists()).toBe(false);
				const successor = `${receipt.file}.spill.capture-successor`;
				await Bun.write(successor, "successor");
				const other = { ...receipt, identity: { ...receipt.identity, ino: receipt.identity.ino + 1n } };
				await expect(deleteEmbeddedFork(other, { surface: "app" })).rejects.toThrow(
					managed ? "Transcript header is missing or unreadable" : "Missing matching fork deletion plan",
				);
				await deleteEmbeddedFork(receipt, { surface: "app" });
				expect(await Bun.file(successor).text()).toBe("successor");
			}
			expect(await Bun.file(source.file).text()).toBe(original);
		}
	});

	it("copies both branches to a new session id while preserving the original", async () => {
		const { root, cwd, agentDir } = await makeSyntheticProject("gjc-sdk-project-fork-");
		const sourceDir = path.join(root, "source");
		const source = await createBranchedSource(cwd, sourceDir);
		const originalText = await Bun.file(source.file).text();
		await expect(listEmbeddedProjectSessions({ cwd, agentDir, directory: "" })).rejects.toThrow(
			"explicit session directory",
		);
		await expect(forkEmbeddedSession({ file: source.file, cwd, directory: "" })).rejects.toThrow(
			"explicit fork destination",
		);
		await expect(forkEmbeddedSession({ file: source.file, cwd, managed: true, agentDir: "" })).rejects.toThrow(
			"explicit fork destination",
		);

		const explicitForkDir = path.join(root, "fork-explicit");
		const explicitForkId = await expectForkAndClose(
			await forkEmbeddedSession({ file: source.file, cwd, directory: explicitForkDir }),
			source,
		);
		const explicitInventory = await listEmbeddedProjectSessions({
			cwd,
			agentDir,
			directory: explicitForkDir,
		});
		expect(explicitInventory.local.map(session => session.id)).toEqual([explicitForkId]);
		expect(explicitInventory.managed.map(session => session.id)).not.toContain(explicitForkId);
		expect(explicitInventory.local.map(session => session.id)).not.toContain(source.id);

		const managedForkId = await expectForkAndClose(
			await forkEmbeddedSession({ file: source.file, cwd, managed: true, agentDir }),
			source,
		);
		const managedInventory = await listEmbeddedProjectSessions({
			cwd,
			agentDir,
			directory: path.join(root, "absent-explicit"),
		});
		expect(managedInventory.managed.map(session => session.id)).toContain(managedForkId);
		expect(managedInventory.local).toEqual([]);

		const sourceInventory = await listEmbeddedProjectSessions({ cwd, agentDir, directory: sourceDir });
		expect(sourceInventory.local.map(session => session.id)).toEqual([source.id]);
		expect(await Bun.file(source.file).text()).toBe(originalText);
		const headerEnd = originalText.indexOf("\n");
		const sourceHeader = JSON.parse(originalText.slice(0, headerEnd)) as { type?: unknown; id?: unknown };
		expect(sourceHeader).toMatchObject({ type: "session", id: source.id });
	});

	it("claims the new copy under the specified surface even in the source directory", async () => {
		const { root, cwd } = await makeSyntheticProject("gjc-fork-owner-");
		const directory = path.join(root, "sessions");
		const source = await createBranchedSource(cwd, directory);
		const fork = await forkEmbeddedSession({ file: source.file, cwd, directory, owner: { surface: "app" } });
		const id = fork.getSessionId();
		try {
			expectForkedTranscript(fork, source);
			expect((await probeSessionOwners([id])).get(id)).toMatchObject({
				state: "held",
				self: true,
				holder: { surface: "app" },
			});
		} finally {
			await closeManagerStrict(fork);
		}
		expect((await probeSessionOwners([id])).get(id)).toEqual({ state: "free" });
	});

	it("updates the current terminal breadcrumb to the published fork", async () => {
		const { root, cwd } = await makeSyntheticProject("gjc-fork-tty-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));
		const pane = `%fork-${crypto.randomUUID()}`;
		const file = path.join(getTerminalSessionsDir(), `tmux-${pane}`);
		const { TMUX, TMUX_PANE } = process.env;
		process.env.TMUX = "test";
		process.env.TMUX_PANE = pane;
		try {
			const fork = await forkEmbeddedSession({ cwd, directory: path.join(root, "copy"), file: source.file });
			const target = fork.getSessionFile();
			await closeManagerStrict(fork);
			const deadline = Date.now() + 3000;
			while (!(await Bun.file(file).exists()) && Date.now() < deadline) await Bun.sleep(10);
			expect(await Bun.file(file).text()).toBe(`${cwd}\n${target}\n`);
		} finally {
			if (TMUX === undefined) delete process.env.TMUX;
			else process.env.TMUX = TMUX;
			if (TMUX_PANE === undefined) delete process.env.TMUX_PANE;
			else process.env.TMUX_PANE = TMUX_PANE;
			await fs.rm(file, { force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"rejects a source changed by managed permission repair without claiming it",
		async () => {
			const { cwd, agentDir } = await makeSyntheticProject("gjc-managed-repair-");
			const destination = SessionManager.managedDestination(cwd, agentDir);
			const source = await createPersistedSession(cwd, destination, ["source"]);
			const original = await Bun.file(source.file).text();
			await fs.chmod(source.file, 0o644);
			const input = { file: source.file, cwd, agentDir, managed: true } as const;
			// The bounded repair walk may defer this file. Force the repair between capture and validation.
			const prepare = SessionManager.managedDestination.bind(SessionManager);
			using repair = vi.spyOn(SessionManager, "managedDestination").mockImplementationOnce((...args) => {
				const prepared = prepare(...args);
				nodeFs.chmodSync(source.file, 0o600);
				return prepared;
			});
			const result = forkEmbeddedSession(input);
			await expect(result).rejects.not.toBeInstanceOf(EmbeddedForkOutcomeUnknownError);
			await expect(result).rejects.toThrow("before publication");
			await expect(result).rejects.toMatchObject({ cause: { reason: "identity-mismatch" } });
			expect(repair).toHaveBeenCalledTimes(1);
			expect((await fs.stat(source.file)).mode & 0o777).toBe(0o600);
			expect(await Bun.file(source.file).text()).toBe(original);
			expect((await fs.readdir(destination.directory)).filter(f => f.endsWith(".jsonl"))).toEqual([
				path.basename(source.file),
			]);
			const copy = await forkEmbeddedSession(input);
			const id = copy.getSessionId();
			try {
				const owners = await probeSessionOwners([source.id, id]);
				expect(owners.get(source.id)).toEqual({ state: "free" });
				expect(owners.get(id)).toMatchObject({ state: "held", self: true });
			} finally {
				await closeManagerStrict(copy);
			}
			expect((await probeSessionOwners([id])).get(id)).toEqual({ state: "free" });
		},
	);

	it.skipIf(process.platform === "win32")(
		"reports uncertain publication without retrying or removing durability evidence",
		async () => {
			const { root, cwd } = await makeSyntheticProject("gjc-fork-durability-");
			const source = await createBranchedSource(cwd, path.join(root, "source"));
			const directory = path.join(root, "destination");
			const open = nodeFs.promises.open;
			const failure = new Error("parent durability failed");
			using failedOpen = vi.spyOn(nodeFs.promises, "open").mockImplementation(async (...args) => {
				if (String(args[0]) === root && args[1] === "r") throw failure;
				return open(...args);
			});
			const result = forkEmbeddedSession({ cwd, directory, file: source.file });
			await expect(result).rejects.toBeInstanceOf(EmbeddedForkOutcomeUnknownError);
			await expect(result).rejects.toMatchObject({ cause: failure });
			expect(failedOpen.mock.calls.filter(([file, flags]) => String(file) === root && flags === "r")).toHaveLength(
				1,
			);
			expect((await fs.readdir(directory)).filter(file => file.endsWith(".jsonl"))).toHaveLength(1);
		},
	);

	it("reports an existing destination rejection as not published instead of unknown", async () => {
		const { root, cwd } = await makeSyntheticProject("gjc-fork-destination-exists-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));
		const directory = path.join(root, "existing-destination");
		await fs.mkdir(directory, { recursive: true });
		let foreignFile: string | undefined;
		const openStagedWriter = FileSessionStorage.prototype.openStagedWriter;
		const collision = vi.spyOn(FileSessionStorage.prototype, "openStagedWriter").mockImplementation(function (
			this: FileSessionStorage,
			filePath: string,
			options?: SessionStorageWriterOpenOptions,
		) {
			const writer = openStagedWriter.call(this, filePath, options);
			return {
				writeLine: writer.writeLine.bind(writer),
				seekToLine: writer.seekToLine.bind(writer),
				patchLine: writer.patchLine.bind(writer),
				flush: writer.flush.bind(writer),
				fsync: writer.fsync.bind(writer),
				closeSync: writer.closeSync.bind(writer),
				publishNoReplace: () => {
					foreignFile = filePath;
					nodeFs.writeFileSync(filePath, "foreign transcript\n", { flag: "wx" });
					writer.publishNoReplace();
				},
			};
		});
		try {
			const result = forkEmbeddedSession({ cwd, directory, file: source.file });
			await expect(result).rejects.not.toBeInstanceOf(EmbeddedForkOutcomeUnknownError);
			await expect(result).rejects.toThrow("destination was not published");
			await expect(result).rejects.toMatchObject({
				cause: { message: expect.stringContaining("staged_publish_rejected:destination_exists") },
			});
			if (!foreignFile) throw new Error("Expected a colliding destination file");
			expect(await Bun.file(foreignFile).text()).toBe("foreign transcript\n");
			expect((await fs.readdir(directory)).filter(file => file.endsWith(".jsonl"))).toEqual([
				path.basename(foreignFile),
			]);
		} finally {
			collision.mockRestore();
		}
	});

	it("reports a destination appearing after the absence check as not published", async () => {
		const { root, cwd } = await makeSyntheticProject("gjc-fork-absence-race-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));
		const directory = path.join(root, "raced-destination");
		const existsSync = FileSessionStorage.prototype.existsSync;
		const race = vi.spyOn(FileSessionStorage.prototype, "existsSync").mockImplementation(function (
			this: FileSessionStorage,
			filePath: string,
		) {
			const exists = existsSync.call(this, filePath);
			if (path.resolve(filePath) === path.resolve(directory) && !exists) {
				nodeFs.mkdirSync(directory);
				nodeFs.writeFileSync(path.join(directory, "foreign.txt"), "foreign");
			}
			return exists;
		});
		try {
			const result = forkEmbeddedSession({ cwd, directory, file: source.file });
			await expect(result).rejects.not.toBeInstanceOf(EmbeddedForkOutcomeUnknownError);
			await expect(result).rejects.toThrow("destination was not published");
			await expect(result).rejects.toMatchObject({
				cause: { message: expect.stringMatching(/already_exists|destination_exists|fork_destination/) },
			});
			expect(await Bun.file(path.join(directory, "foreign.txt")).text()).toBe("foreign");
			expect((await fs.readdir(directory)).filter(file => file.endsWith(".jsonl"))).toEqual([]);
		} finally {
			race.mockRestore();
		}
	});

	it("reports destination setup failure before publication as retryable", async () => {
		const { root, cwd } = await makeSyntheticProject("gjc-fork-prepublication-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));
		const original = await Bun.file(source.file).text();
		const destination = path.join(root, "missing-parent", "fork-destination");
		const result = forkEmbeddedSession({ cwd, directory: destination, file: source.file });
		await expect(result).rejects.not.toBeInstanceOf(EmbeddedForkOutcomeUnknownError);
		await expect(result).rejects.toThrow("before publication");
		await expect(result).rejects.toMatchObject({ cause: { code: "ENOENT" } });
		expect(await Bun.file(source.file).text()).toBe(original);
		await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });
		await fs.mkdir(path.dirname(destination), { recursive: true });
		const forked = await forkEmbeddedSession({ cwd, directory: destination, file: source.file });
		try {
			expectForkedTranscript(forked, source);
		} finally {
			await closeManagerStrict(forked);
		}
		expect(await Bun.file(source.file).text()).toBe(original);
	});

	it("forks when the expected source session id matches the captured header", async () => {
		const { root, cwd, agentDir } = await makeSyntheticProject("gjc-sdk-project-fork-expected-match-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));

		const explicitFork = await forkEmbeddedSession({
			file: source.file,
			cwd,
			directory: path.join(root, "fork-explicit"),
			expectedSourceSessionId: source.id,
		});
		try {
			expectForkedTranscript(explicitFork, source);
		} finally {
			await closeManagerStrict(explicitFork);
		}

		const managedFork = await forkEmbeddedSession({
			file: source.file,
			cwd,
			managed: true,
			agentDir,
			expectedSourceSessionId: source.id,
		});
		try {
			expectForkedTranscript(managedFork, source);
		} finally {
			await closeManagerStrict(managedFork);
		}
	});

	it("rejects a swapped transcript before destination setup and closes the capture", async () => {
		const { root, cwd, agentDir } = await makeSyntheticProject("gjc-sdk-project-fork-expected-swap-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));
		const other = await createBranchedSource(cwd, path.join(root, "other"));
		const destination = path.join(root, "fork-destination");
		const swappedFile = path.join(root, "swapped.jsonl");
		await Bun.write(swappedFile, await Bun.file(other.file).text());

		const originalCapture = SessionManager.captureTranscriptStrict.bind(SessionManager);
		let closeCount = 0;
		using captureSpy = vi.spyOn(SessionManager, "captureTranscriptStrict").mockImplementation((...args) => {
			const captured = originalCapture(...args);
			if (captured.kind !== "captured") return captured;
			const close = captured.snapshot.close.bind(captured.snapshot);
			return {
				kind: "captured" as const,
				snapshot: {
					...captured.snapshot,
					close: () => {
						closeCount += 1;
						close();
					},
				},
			};
		});
		using destinationSpy = vi.spyOn(SessionManager, "managedDestination");

		const mismatched = forkEmbeddedSession({
			file: source.file,
			cwd,
			directory: destination,
			expectedSourceSessionId: other.id,
		});
		await expect(mismatched).rejects.not.toBeInstanceOf(EmbeddedForkOutcomeUnknownError);
		await expect(mismatched).rejects.toThrow("source session id mismatch before publication");
		await expect(mismatched).rejects.toMatchObject({ cause: { reason: "identity-mismatch" } });
		expect(closeCount).toBe(1);
		expect(destinationSpy).not.toHaveBeenCalled();
		await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });

		const swapped = forkEmbeddedSession({
			file: swappedFile,
			cwd,
			managed: true,
			agentDir,
			expectedSourceSessionId: source.id,
		});
		await expect(swapped).rejects.not.toBeInstanceOf(EmbeddedForkOutcomeUnknownError);
		await expect(swapped).rejects.toThrow("source session id mismatch before publication");
		await expect(swapped).rejects.toMatchObject({ cause: { reason: "identity-mismatch" } });
		expect(closeCount).toBe(2);
		expect(destinationSpy).not.toHaveBeenCalled();
		expect((await fs.readdir(agentDir)).filter(file => file.endsWith(".jsonl"))).toEqual([]);

		const matched = forkEmbeddedSession({
			file: source.file,
			cwd,
			directory: destination,
			expectedSourceSessionId: source.id,
		});
		const forked = await matched;
		try {
			expectForkedTranscript(forked, source);
		} finally {
			await closeManagerStrict(forked);
		}
		await expect(captureSpy).toHaveBeenCalledTimes(3);
	});

	it("rejects an empty expected source session id before capture or destination setup", async () => {
		const { root, cwd } = await makeSyntheticProject("gjc-sdk-project-fork-expected-empty-");
		const source = await createBranchedSource(cwd, path.join(root, "source"));
		const destination = path.join(root, "fork-destination");
		using captureSpy = vi.spyOn(SessionManager, "captureTranscriptStrict");

		await expect(
			forkEmbeddedSession({ file: source.file, cwd, directory: destination, expectedSourceSessionId: "" }),
		).rejects.toThrow("Expected source session id must not be empty");
		expect(captureSpy).not.toHaveBeenCalled();
		await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("rejects an invalid capture without creating a destination", async () => {
		const { root, cwd } = await makeSyntheticProject("gjc-sdk-project-fork-invalid-");
		const sourceDir = path.join(root, "invalid-source");
		await fs.mkdir(sourceDir, { recursive: true });
		const destination = path.join(root, "fork-destination");

		const missing = path.join(sourceDir, "missing.jsonl");
		await expect(forkEmbeddedSession({ file: missing, cwd, directory: destination })).rejects.toThrow(
			"Could not capture source transcript for fork",
		);
		await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });

		const malformed = path.join(sourceDir, "malformed.jsonl");
		await Bun.write(malformed, "not a transcript\n");
		await expect(forkEmbeddedSession({ file: malformed, cwd, directory: destination })).rejects.toThrow(
			"Could not capture source transcript for fork",
		);
		await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });

		const invalidEntry = path.join(sourceDir, "invalid-entry.jsonl");
		const invalidHeader = JSON.stringify({
			type: "session",
			version: 5,
			id: "invalid-entry",
			timestamp: TIMESTAMP,
			cwd,
		});
		const invalidRecord = JSON.stringify({
			type: "unknown_entry",
			id: "bad",
			parentId: null,
			timestamp: TIMESTAMP,
		});
		await Bun.write(invalidEntry, `${invalidHeader}\n${invalidRecord}\n`);
		await expect(forkEmbeddedSession({ file: invalidEntry, cwd, directory: destination })).rejects.toThrow(
			"Could not create captured session fork",
		);
		const agentDir = path.join(root, "managed");
		await expect(forkEmbeddedSession({ file: invalidEntry, cwd, managed: true, agentDir })).rejects.toMatchObject({
			name: "Error",
			cause: { reason: "malformed" },
		});
		const prepared = await fs.readdir(agentDir, { recursive: true });
		expect(prepared.length).toBeGreaterThan(0);
		expect(prepared.filter(file => file.endsWith(".jsonl"))).toEqual([]);
		expect((await listEmbeddedProjectSessions({ cwd, agentDir, directory: destination })).managed).toEqual([]);
		await expect(fs.access(destination)).rejects.toMatchObject({ code: "ENOENT" });
	});
});
