import { afterEach, expect, test, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@gajae-code/natives";
import { forkEmbeddedSession, listEmbeddedProjectSessions } from "../src/sdk";
import { ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";
import { SessionManager, SessionNearLimitRewriteError } from "../src/session/session-manager";
import { probeSessionOwners } from "../src/session/session-ownership";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

const probe = async (sessionId: string) => (await probeSessionOwners([sessionId])).get(sessionId);

/** A persisted managed transcript that no process holds. */
async function transcript() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-prepared-fork-")));
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	await Promise.all([agentDir, cwd].map(directory => fs.mkdir(directory, { recursive: true })));
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "earlier turn" }], timestamp: 1 });
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	const sessionId = manager.getSessionId();
	if (!file) throw new Error("Missing transcript");
	await manager.close();
	// `create` claims its fresh id in the background, so that claim can land just after the close
	// and is released when it does.
	for (let attempt = 0; (await probe(sessionId))?.state !== "free"; attempt++) {
		if (attempt > 200) throw new Error("The writer's claim was never released");
		await Bun.sleep(10);
	}
	return { agentDir, cwd, file, sessionId };
}

test.each([true, false])("fork awaits durable ID recording before discovery (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const inventory = async () => {
		const items = await listEmbeddedProjectSessions({ agentDir, cwd, directory: cwd });
		return (managed ? items.managed : items.local).map(row => row.id);
	};
	const input = { file, cwd, ...(managed ? { agentDir, managed: true as const } : { directory: cwd }) };
	const original = await inventory();
	const recorded: string[] = [];
	const fork = await forkEmbeddedSession({
		...input,
		beforePublish: async id => {
			recorded.push(id);
			await Bun.sleep(5);
			expect(await inventory()).toEqual(original);
		},
	});
	cleanups.push(() => fork.close());
	expect(recorded).toEqual([fork.getSessionId()]);
	expect(await inventory()).toContain(fork.getSessionId());
	const published = await inventory();
	let rejectedId = "";
	await expect(
		forkEmbeddedSession({
			...input,
			beforePublish: async id => {
				rejectedId = id;
				throw new Error("catalog write refused");
			},
		}),
	).rejects.toThrow("before publication");
	expect(rejectedId).not.toBe("");
	expect(await inventory()).toEqual(published);
	expect((await probe(rejectedId))?.state).toBe("free");
});

test("rejected beforePublish with a missing destination removes the private staging directory", async () => {
	const { cwd, file } = await transcript();
	const destination = path.join(cwd, "missing-session");
	await expect(
		forkEmbeddedSession({
			file,
			cwd,
			directory: destination,
			beforePublish: async () => {
				throw new Error("catalog write refused");
			},
		}),
	).rejects.toThrow("destination setup failed before publication");
	expect(await fs.readdir(cwd)).toEqual([]);
});

test("rejected beforePublish keeps a staging directory replaced at its path", async () => {
	const { cwd, file } = await transcript();
	const destination = path.join(cwd, "missing-session");
	let replacement: string | undefined;
	await expect(
		forkEmbeddedSession({
			file,
			cwd,
			directory: destination,
			beforePublish: async () => {
				const staging = (await fs.readdir(cwd)).find(entry => entry.startsWith(".missing-session.fork-staging-"));
				if (!staging) throw new Error("Missing private staging directory");
				const original = path.join(cwd, staging);
				const displaced = `${original}.displaced`;
				await fs.rename(original, displaced);
				await fs.mkdir(original);
				await Bun.write(path.join(original, "foreign.txt"), "foreign");
				replacement = original;
				cleanups.push(async () => {
					await fs.rm(original, { recursive: true, force: true });
					await fs.rm(displaced, { recursive: true, force: true });
				});
				throw new Error("catalog write refused");
			},
		}),
	).rejects.toThrow();
	if (!replacement) throw new Error("Missing replacement staging directory");
	expect(await fs.readdir(replacement)).toEqual(["foreign.txt"]);
	expect(await Bun.file(path.join(replacement, "foreign.txt")).text()).toBe("foreign");
});

test("a populated tree swapped in before staging ownership is captured is never deleted", async () => {
	const { cwd, file } = await transcript();
	const destination = path.join(cwd, "missing-session");
	const mkdtempSync = nodeFs.mkdtempSync;
	let staging: string | undefined;
	const swap = vi.spyOn(nodeFs, "mkdtempSync").mockImplementation(((prefix: string) => {
		const created = mkdtempSync(prefix);
		if (prefix.includes(".missing-session.fork-staging-")) {
			staging = created;
			nodeFs.renameSync(created, `${created}.displaced`);
			nodeFs.mkdirSync(path.join(created, "nested"), { recursive: true });
		}
		return created;
	}) as typeof nodeFs.mkdtempSync);
	let published = false;
	try {
		await expect(
			forkEmbeddedSession({
				file,
				cwd,
				directory: destination,
				beforePublish: async () => {
					published = true;
				},
			}),
		).rejects.toThrow();
	} finally {
		swap.mockRestore();
	}
	if (!staging) throw new Error("Missing private staging directory");
	expect(published).toBe(false);
	expect(await fs.readdir(staging)).toEqual(["nested"]);
	expect(await fs.readdir(cwd)).not.toContain("missing-session");
});

async function replaceWithSameBytes(target: string): Promise<string> {
	const bytes = await Bun.file(target).text();
	const replacement = `${target}.new`;
	await Bun.write(replacement, bytes);
	await fs.rename(replacement, target);
	return bytes;
}

test.each([
	true,
	false,
])("unpublished branch never adopts a collision at its reserved path (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({
		file,
		cwd,
		...(managed ? { agentDir, managed: true as const } : { directory: cwd }),
	});
	cleanups.push(() => fork.close());
	const prepared = await fork.prepareNewSession({ parentSession: fork.getSessionFile() });
	if (!prepared.sessionFile) throw new Error("Missing reservation");
	const occupant = `${JSON.stringify({ type: "session", id: prepared.sessionId, cwd })}\n`;
	await Bun.write(prepared.sessionFile, occupant);
	await expect(fork.ensurePreparedNewSessionOnDisk(prepared)).rejects.toThrow(
		managed ? "destination_conflict" : "staged_publish_rejected",
	);
	await fork.discardPreparedNewSession(prepared);
	expect(await Bun.file(prepared.sessionFile).text()).toBe(occupant);
});

test.each([
	true,
	false,
])("committed empty branch first write records a publication receipt (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({
		file,
		cwd,
		...(managed ? { agentDir, managed: true as const } : { directory: cwd }),
	});
	cleanups.push(() => fork.close());
	const stage = await fork.prepareNewSession({ parentSession: fork.getSessionFile() });
	fork.commitPreparedNewSession(stage);
	expect(fork.hasUnpublishedForkReservation()).toBe(true);
	fork.appendMessage({
		role: "user",
		content: [{ type: "text", text: "first turn after reservation" }],
		timestamp: 2,
	});
	await fork.ensureOnDisk();
	const receipt = fork.getForkPublication();
	if (!receipt) throw new Error("Missing first-write publication receipt");
	const stat = await fs.stat(stage.sessionFile!, { bigint: true });
	expect(receipt).toMatchObject({
		file: stage.sessionFile,
		managed,
		sessionId: stage.sessionId,
		identity: { ino: stat.ino },
	});
	expect(fork.hasUnpublishedForkReservation()).toBe(false);
});

test.each([
	true,
	false,
])("committed empty branch first-write collision is a definite refusal and preserves the occupant (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({
		file,
		cwd,
		...(managed ? { agentDir, managed: true as const } : { directory: cwd }),
	});
	cleanups.push(() => fork.close().catch(() => {}));
	const stage = await fork.prepareNewSession({ parentSession: fork.getSessionFile() });
	fork.commitPreparedNewSession(stage);
	const target = stage.sessionFile!;
	const occupant = `${JSON.stringify({ type: "session", id: stage.sessionId, cwd })}\n`;
	await Bun.write(target, occupant);
	const before = await fs.stat(target, { bigint: true });
	fork.appendMessage({
		role: "user",
		content: [{ type: "text", text: "first turn after collision" }],
		timestamp: 2,
	});
	await expect(fork.ensureOnDisk()).rejects.toThrow(managed ? "destination_conflict" : "staged_publish_rejected");
	expect(fork.hasUncertainTranscriptWrite()).toBe(false);
	expect(fork.getForkPublication()).toBeUndefined();
	expect(await Bun.file(target).text()).toBe(occupant);
	const after = await fs.stat(target, { bigint: true });
	expect(after.ino).toBe(before.ino);
});

test.each([
	true,
	false,
])("model selection on a reserved branch never replaces a collision at its reserved path (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({
		file,
		cwd,
		...(managed ? { agentDir, managed: true as const } : { directory: cwd }),
	});
	cleanups.push(() => fork.close());
	const stage = await fork.prepareNewSession({ parentSession: fork.getSessionFile() });
	fork.commitPreparedNewSession(stage);
	const target = stage.sessionFile!;
	const occupant = `${JSON.stringify({ type: "session", id: stage.sessionId, cwd })}\n`;
	await Bun.write(target, occupant);
	const before = await fs.stat(target, { bigint: true });
	const selection = await fork.stageDefaultModelSelection("fixture/selected", undefined, {
		appendTemporaryModelChange: false,
		appendThinkingLevel: false,
		configuredDefaultChain: ["fixture/selected"],
	});
	expect(fork.promoteDefaultModelSelection(selection)).toEqual({ kind: "promoted" });
	expect(await Bun.file(target).text()).toBe(occupant);
	const after = await fs.stat(target, { bigint: true });
	expect(after.ino).toBe(before.ino);
});

test.each([
	true,
	false,
])("prepared branch publication records the committed branch receipt (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({
		file,
		cwd,
		...(managed ? { agentDir, managed: true as const } : { directory: cwd }),
	});
	cleanups.push(() => fork.close());
	const stage = await fork.prepareBranchedSession(fork.getLeafId()!);
	fork.commitPreparedNewSession(stage);
	const receipt = fork.getForkPublication();
	if (!receipt) throw new Error("Missing branch publication receipt");
	const stat = await fs.stat(stage.sessionFile!, { bigint: true });
	expect(receipt).toMatchObject({
		file: stage.sessionFile,
		managed,
		sessionId: stage.sessionId,
		identity: { ino: stat.ino },
	});
});

test.each([
	true,
	false,
])("pre-commit replacement ends discarded fork ownership instead of retrying close (managed=%s)", async managed => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({
		file,
		cwd,
		...(managed ? { agentDir, managed: true as const } : { directory: cwd }),
	});
	const stage = await fork.prepareBranchedSession(fork.getLeafId()!);
	const target = stage.sessionFile!;
	const bytes = await replaceWithSameBytes(target);
	expect(() => fork.commitPreparedNewSession(stage)).toThrow("fork_transcript_changed");
	await expect(fork.discardPreparedNewSession(stage)).rejects.toThrow("fork_transcript_changed");
	// Terminal loss releases only the discarded target claim before strict close.
	expect((await probe(stage.sessionId))?.state).toBe("free");
	expect((await probe(fork.getSessionId()))?.state).toBe("held");
	expect((await fork.closeStrict()).kind).toBe("closed");
	expect(await Bun.file(target).text()).toBe(bytes);
});

test("an explicit captured fork adopts the branch writer baseline for session-only model selection", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	cleanups.push(() => fork.close());
	const predecessor = fork.getSessionFile()!;
	const before = await Bun.file(predecessor).text();
	const branch = await fork.prepareBranchedSession(fork.getLeafId()!);
	fork.commitPreparedNewSession(branch);
	const target = branch.sessionFile!;
	const select = () =>
		fork.stageDefaultModelSelection("fixture/selected", undefined, {
			appendTemporaryModelChange: false,
			appendThinkingLevel: false,
			configuredDefaultChain: ["fixture/selected"],
			preserveGlobalProfile: true,
		});
	expect(fork.promoteDefaultModelSelection(await select())).toEqual({ kind: "promoted" });
	const bytes = await Bun.file(target).text();
	expect(bytes).toContain('"model":"fixture/selected"');
	await replaceWithSameBytes(target);
	await expect(select()).rejects.toThrow("session_transcript_changed_before_repair");
	expect(await Bun.file(target).text()).toBe(bytes);
	expect(await Bun.file(predecessor).text()).toBe(before);
});

test("discard removes only the empty explicit local root created for the branch", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	cleanups.push(() => fork.close());
	const stage = await fork.prepareBranchedSession(fork.getLeafId()!);
	const root = stage.sessionFile!.slice(0, -6);
	expect(await fs.readdir(root)).toEqual(["local"]);
	await fork.discardPreparedNewSession(stage);
	await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
});

test("an already removed explicit branch root does not block strict close", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	const stage = await fork.prepareBranchedSession(fork.getLeafId()!);
	const root = stage.sessionFile!.slice(0, -6);
	await fs.rmdir(path.join(root, "local"));
	await fs.rmdir(root);
	await fork.discardPreparedNewSession(stage);
	expect((await fork.closeStrict()).kind).toBe("closed");
});

test("a regular file replacing a prepared local tree is preserved without blocking strict close", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	const stage = await fork.prepareBranchedSession(fork.getLeafId()!);
	const root = stage.sessionFile!.slice(0, -6);
	await fs.rename(root, `${root}.previous`);
	await Bun.write(root, "replacement");
	await expect(fork.discardPreparedNewSession(stage)).rejects.toThrow(/not_directory|identity_mismatch|reparse_point/);
	expect((await fork.closeStrict()).kind).toBe("closed");
	expect(await Bun.file(root).text()).toBe("replacement");
});

test("unissued explicit first-turn branches release only their own empty tree after close", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	const stage = await fork.prepareNewSession({ parentSession: fork.getSessionFile() });
	fork.commitPreparedNewSession(stage);
	const root = stage.sessionFile!.slice(0, -6);
	expect(await fs.readdir(root)).toEqual(["local"]);
	expect(fork.hasUnpublishedForkReservation()).toBe(true);
	expect((await fork.closeStrict()).kind).toBe("closed");
	fork.discardReservedForkArtifacts();
	await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
});

test("failed explicit reservation cleanup preserves a file added after its empty snapshot", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	cleanups.push(() => fork.close().catch(() => {}));
	const realSnapshot = natives.snapshotDirectoryTree;
	const realRename = natives.renameNoReplacePath;
	let snapshots = 0;
	let intruder: string | undefined;
	const snapshotSpy = vi.spyOn(natives, "snapshotDirectoryTree").mockImplementation(directory => {
		const result = realSnapshot(directory);
		if (directory.includes(".local-")) {
			snapshots++;
			if (snapshots === 2) {
				intruder = path.join(directory, "local", "intruder.txt");
				nodeFs.writeFileSync(intruder, "preserve");
			}
		}
		return result;
	});
	const renameSpy = vi.spyOn(natives, "renameNoReplacePath").mockImplementation((source, destination) => {
		if (typeof source === "string" && source.includes(".local-")) throw new Error("simulated_local_root_conflict");
		return realRename(source, destination);
	});
	try {
		await expect(fork.prepareBranchedSession(fork.getLeafId()!)).rejects.toThrow("simulated_local_root_conflict");
		expect(intruder).toBeDefined();
		expect(nodeFs.readFileSync(intruder!, "utf8")).toBe("preserve");
	} finally {
		snapshotSpy.mockRestore();
		renameSpy.mockRestore();
	}
});

test("failed explicit new-session root reservation releases only the new claim and keeps the original writer", async () => {
	const { cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
	cleanups.push(() => fork.close().catch(() => {}));
	const writer = fork.getSessionId();
	const predecessor = fork.getSessionFile()!;
	const before = await Bun.file(predecessor).text();
	const realRename = natives.renameNoReplacePath;
	let reservedRoot: string | undefined;
	const renameSpy = vi.spyOn(natives, "renameNoReplacePath").mockImplementation((source, destination) => {
		if (typeof source === "string" && source.includes(".local-")) {
			reservedRoot = destination;
			throw new Error("simulated_local_root_conflict");
		}
		return realRename(source, destination);
	});
	try {
		await expect(fork.prepareNewSession({ parentSession: fork.getSessionFile() })).rejects.toThrow(
			"simulated_local_root_conflict",
		);
	} finally {
		renameSpy.mockRestore();
	}
	if (!reservedRoot) throw new Error("Missing reserved root");
	const name = path.basename(reservedRoot);
	const separator = name.lastIndexOf("_");
	if (separator < 0) throw new Error("Missing session id in reserved root");
	const newSessionId = name.slice(separator + 1);
	// The claim must be gone before any close or retry can settle it.
	expect((await probe(newSessionId))?.state).toBe("free");
	expect((await probe(writer))?.state).toBe("held");
	expect(await Bun.file(predecessor).text()).toBe(before);
});

test.skipIf(process.platform !== "linux").each([false, true])(
	"explicit new-session root reservation works without rename flags (occupied=%s)",
	async occupied => {
		const { cwd, file } = await transcript();
		const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
		cleanups.push(() => fork.close().catch(() => {}));
		const realRename = natives.renameNoReplacePath;
		let reservedRoot: string | undefined;
		const renameSpy = vi.spyOn(natives, "renameNoReplacePath").mockImplementation((source, destination) => {
			if (!source.includes(".local-")) return realRename(source, destination);
			reservedRoot = destination;
			if (occupied) {
				nodeFs.mkdirSync(destination);
				nodeFs.writeFileSync(path.join(destination, "keep"), "other writer");
			}
			return {
				ok: false,
				code: "invalid_request",
				mutationState: "not_committed",
				durabilityState: "not_attempted",
				reason: "invalid_request",
				primitive: "renameat2_noreplace",
				phase: "preflight",
				diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
			} as ReturnType<typeof natives.renameNoReplacePath>;
		});
		try {
			const prepared = fork.prepareNewSession({ parentSession: fork.getSessionFile() });
			if (occupied) {
				await expect(prepared).rejects.toThrow("fork_artifact_root_conflict:destination_exists");
				expect(nodeFs.readdirSync(reservedRoot!)).toEqual(["keep"]);
			} else {
				const stage = await prepared;
				expect(nodeFs.readdirSync(reservedRoot!)).toEqual(["local"]);
				await fork.discardPreparedNewSession(stage);
				expect(nodeFs.existsSync(reservedRoot!)).toBe(false);
			}
			expect(nodeFs.readdirSync(cwd).filter(name => name.includes(".local-"))).toEqual([]);
		} finally {
			renameSpy.mockRestore();
		}
	},
);

// POSIX exact removal retains a quarantined namespace; Windows deletes it and returns success.
test.skipIf(process.platform === "win32")(
	"failed explicit new-session reservation preserves a replacement at its retained staging path",
	async () => {
		const { cwd, file } = await transcript();
		const fork = await forkEmbeddedSession({ file, cwd, directory: cwd });
		cleanups.push(() => fork.close().catch(() => {}));
		const realRename = natives.renameNoReplacePath;
		const realExactRemove = natives.exactRemoveDirectoryTree;
		let retained: string | undefined;
		const renameSpy = vi.spyOn(natives, "renameNoReplacePath").mockImplementation((source, destination) => {
			if (typeof source === "string" && source.includes(".local-")) throw new Error("simulated_local_root_conflict");
			return realRename(source, destination);
		});
		const removeSpy = vi.spyOn(natives, "exactRemoveDirectoryTree").mockImplementation((...args) => {
			const result = realExactRemove(...args);
			if (
				result.code === "cleanup_pending" &&
				typeof result.detachedPath === "string" &&
				result.detachedPath.includes(".local-")
			) {
				retained = result.detachedPath;
				nodeFs.renameSync(retained, `${retained}.original`);
				nodeFs.mkdirSync(retained);
				nodeFs.mkdirSync(path.join(retained, "local"));
			}
			return result;
		});
		try {
			await expect(fork.prepareNewSession({ parentSession: fork.getSessionFile() })).rejects.toThrow(
				"simulated_local_root_conflict",
			);
		} finally {
			renameSpy.mockRestore();
			removeSpy.mockRestore();
		}
		if (!retained) throw new Error("Missing retained staging path");
		expect(nodeFs.lstatSync(retained).isDirectory()).toBe(true);
		expect(nodeFs.readdirSync(retained)).toEqual(["local"]);
	},
);

test("managed reserved first write treats a pre-install store failure as not published", async () => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, agentDir, managed: true as const });
	cleanups.push(() => fork.close().catch(() => {}));
	const stage = await fork.prepareNewSession({ parentSession: fork.getSessionFile() });
	fork.commitPreparedNewSession(stage);
	fork.appendMessage({
		role: "user",
		content: [{ type: "text", text: "first turn after reservation" }],
		timestamp: 2,
	});
	const storeSpy = vi.spyOn(ManagedSessionDescendantStore.prototype, "publishNoReplaceSync").mockImplementation(() => {
		throw new Error("managed_staging_exhausted");
	});
	try {
		await expect(fork.ensureOnDisk()).rejects.toThrow("managed_staging_exhausted");
		expect(fork.hasUncertainTranscriptWrite()).toBe(false);
		expect(fork.getForkPublication()).toBeUndefined();
	} finally {
		storeSpy.mockRestore();
	}
});

test("managed reserved near-limit first write keeps the compaction retry contract", async () => {
	const { agentDir, cwd, file } = await transcript();
	const fork = await forkEmbeddedSession({ file, cwd, agentDir, managed: true as const });
	cleanups.push(() => fork.close().catch(() => {}));
	const stage = await fork.prepareNewSession({ parentSession: fork.getSessionFile() });
	fork.commitPreparedNewSession(stage);
	fork.appendMessage({
		role: "user",
		content: [{ type: "text", text: "first turn after reservation" }],
		timestamp: 2,
	});
	const storeSpy = vi.spyOn(ManagedSessionDescendantStore.prototype, "publishNoReplaceSync").mockImplementation(() => {
		throw new Error("content_too_large");
	});
	try {
		await expect(fork.ensureOnDisk()).rejects.toBeInstanceOf(SessionNearLimitRewriteError);
		expect(fork.hasUncertainTranscriptWrite()).toBe(false);
		expect(fork.getLatchedPersistenceFailure()).toBeUndefined();
		expect(fork.getForkPublication()).toBeUndefined();
		storeSpy.mockRestore();
		await fork.ensureOnDisk();
		expect(fork.getForkPublication()).toBeDefined();
	} finally {
		storeSpy.mockRestore();
	}
});
