import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as native from "@gajae-code/natives";
import { logger } from "@gajae-code/utils";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	recoverStagedTranscriptRetirements,
} from "../src/session/internal/managed-session-storage";
import { SessionManager } from "../src/session/session-manager";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const temp = trackTempDirs();
const deferred = { deferArtifactFinalize: true };
const metadata = { systemPrompt: "test", task: "accepted", tools: [] };

const parents: SessionManager[] = [];
afterEach(async () => {
	for (const parent of parents.splice(0)) await parent.close();
});

async function candidate(managed: boolean, appendInit = true) {
	const root = await temp.mkdtemp(path.join(tmpdir(), "gjc-staged-rollback-"));
	const cwd = path.join(root, "cwd");
	const agentDir = path.join(root, "agent");
	await mkdir(cwd);
	await mkdir(agentDir);
	const parent = managed ? SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir)) : undefined;
	if (parent) parents.push(parent);
	await parent?.flush();
	const artifacts = parent?.getArtifactManager();
	await artifacts?.save("parent sibling", "sibling");
	const store = artifacts?.getManagedStore();
	if (managed && !store) throw new Error("Missing managed parent");
	const directory = artifacts?.dir ?? path.join(root, "candidate");
	const final = path.join(store ? directory : root, "candidate.jsonl");
	const manager = store
		? await SessionManager.openStagedNestedManaged(
				final,
				SessionManager.nestedManagedDestination(store, directory),
				store,
			)
		: await SessionManager.openStaged(final);
	const id = await manager.saveArtifact("candidate payload", "tool");
	if (!id) throw new Error("Missing artifact");
	if (appendInit) manager.appendSessionInit({ ...metadata, task: `artifact://${id}` });
	const payload = async () => {
		const files = await readdir(directory);
		const name = files.find(file => file.endsWith(".tool.log"));
		return name ? readFile(path.join(directory, name), "utf8") : undefined;
	};
	return { manager, store, final, payload };
}

// A chmod immediately after publication can land in the same filesystem tick.
// Retry only the fixture mutation, never the operation under test. Native hooks are synchronous.
function advanceCtime(file: string): void {
	const before = fs.statSync(file, { bigint: true });
	const deadline = performance.now() + 1500;
	do {
		fs.chmodSync(file, 0o400);
		fs.chmodSync(file, Number(before.mode & 0o777n));
		if (fs.statSync(file, { bigint: true }).ctimeNs !== before.ctimeNs) return;
		Bun.sleepSync(5);
	} while (performance.now() < deadline);
	throw new Error("Fixture ctime did not advance");
}

async function replaceWithCopy(final: string) {
	const bytes = await readFile(final);
	await writeFile(`${final}.next`, bytes, { mode: 0o600, flag: "wx" });
	await rename(`${final}.next`, final);
	return bytes;
}

for (const managed of [false, true]) {
	it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
		`revisits both retirement parents on the next ${managed ? "managed" : "plain"} staged attempt`,
		async () => {
			const previous = ManagedSessionStorageTestHooks.forcePathBacked;
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			try {
				const { manager, store, final } = await candidate(managed);
				const canonicalFinal = path.join(fs.realpathSync(path.dirname(final)), path.basename(final));
				const staging = manager.getSessionFile();
				if (!staging) throw new Error("Missing staging path");
				using retire = spyOn(native, "retireTranscript");
				await manager.commitStaged(deferred);
				await manager.rollbackCommittedStaged();
				const withdrawn = retire.mock.calls.find(([file]) => file === canonicalFinal);
				if (!withdrawn) throw new Error("Missing journaled withdrawal");
				const journal = withdrawn[2];
				if (store)
					expect(journal).toBe(path.join(fs.realpathSync(store.profileAgentDir), "transcript-retirements"));
				const peer = path.join(path.dirname(staging), `.gjc-remove-${process.pid}-${crypto.randomUUID()}`);
				await mkdir(peer, { mode: 0o700 });
				await writeFile(path.join(peer, "payload"), "unissued", { mode: 0o600 });
				const parent = await stat(path.dirname(staging), { bigint: true });
				const partial = path.join(journal, `retire-v1-${parent.dev}-${parent.ino}-${path.basename(peer)}`);
				await writeFile(partial, "torn", { mode: 0o600, flag: "wx" });
				using replay = spyOn(native, "recoverTranscriptRetirements");
				const next = store
					? await SessionManager.openStagedNestedManaged(
							canonicalFinal,
							SessionManager.nestedManagedDestination(store, store.dir),
							store,
						)
					: await SessionManager.openStaged(canonicalFinal);
				const second = next.getSessionFile();
				expect(second).not.toBe(staging);
				expect(replay).toHaveBeenCalledWith(path.dirname(canonicalFinal), journal);
				expect(replay).toHaveBeenCalledWith(path.dirname(staging), journal);
				await next.discardStaged();
				expect(retire.mock.calls.some(([file, , dir]) => file === second && dir === journal)).toBe(true);
				expect(await readFile(path.join(peer, "payload"), "utf8")).toBe("unissued");
				expect(await readFile(partial, "utf8")).toBe("torn");
				await unlink(partial);
			} finally {
				ManagedSessionStorageTestHooks.forcePathBacked = previous;
			}
		},
	);
}

it.skipIf(process.platform !== "linux")(
	"does not require the path retirement journal for retained sessions",
	async () => {
		const { manager, store, final } = await candidate(true);
		if (!store) throw new Error("Missing retained store");
		const collision = path.join(store.profileAgentDir, "transcript-retirements");
		await writeFile(collision, "reserved", { flag: "wx", mode: 0o600 });
		await manager.discardStaged();
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		const next = await SessionManager.openStagedNestedManaged(
			final,
			SessionManager.nestedManagedDestination(store, store.dir),
			store,
		);
		await next.discardStaged();
		expect(await readFile(collision, "utf8")).toBe("reserved");
		expect(
			warn.mock.calls.some(
				([message, meta]) =>
					message === "Cannot inspect staged transcript retirements" &&
					(meta as { code?: string } | undefined)?.code === "unsafe_transcript_journal",
			),
		).toBe(true);
	},
);

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"skips an absent retirement parent but reports other parent lookup failures",
	async () => {
		const root = await temp.mkdtemp(path.join(tmpdir(), "gjc-retirement-parent-"));
		const profile = path.join(root, "profile");
		const journal = path.join(profile, "transcript-retirements");
		await mkdir(profile, { mode: 0o700 });
		await mkdir(journal, { mode: 0o700 });
		using warn = spyOn(logger, "warn").mockImplementation(() => {});
		using replay = spyOn(native, "recoverTranscriptRetirements");
		recoverStagedTranscriptRetirements(profile, path.join(root, "missing-parent"));
		expect(replay).not.toHaveBeenCalled();
		expect(warn).not.toHaveBeenCalled();
		const blocker = path.join(root, "blocker");
		await writeFile(blocker, "file", { mode: 0o600 });
		recoverStagedTranscriptRetirements(profile, path.join(blocker, "child"));
		expect(replay).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith("Cannot inspect staged transcript retirement parent", { code: "ENOTDIR" });
	},
);

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"does not warn when a fresh nested session has no final parent directory yet",
	async () => {
		const previous = ManagedSessionStorageTestHooks.forcePathBacked;
		ManagedSessionStorageTestHooks.forcePathBacked = true;
		try {
			const root = await temp.mkdtemp(path.join(tmpdir(), "gjc-staged-fresh-"));
			const cwd = path.join(root, "cwd");
			const agentDir = path.join(root, "agent");
			await mkdir(cwd);
			await mkdir(agentDir);
			const parent = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
			parents.push(parent);
			await parent.flush();
			const artifacts = parent.getArtifactManager();
			await artifacts?.save("parent sibling", "sibling");
			const store = artifacts?.getManagedStore();
			if (!store) throw new Error("Missing managed parent");
			const journal = path.join(store.profileAgentDir, "transcript-retirements");
			await mkdir(journal, { mode: 0o700 });
			const directory = path.join(store.dir, "fresh-child");
			const final = path.join(directory, "candidate.jsonl");
			using warn = spyOn(logger, "warn").mockImplementation(() => {});
			const manager = await SessionManager.openStagedNestedManaged(
				final,
				SessionManager.nestedManagedDestination(store, directory),
				store,
			);
			expect(
				warn.mock.calls.filter(([message]) => message === "Staged transcript retirement remains pending"),
			).toEqual([]);
			await manager.discardStaged();
		} finally {
			ManagedSessionStorageTestHooks.forcePathBacked = previous;
		}
	},
);

it("rejects a header changed immediately after no-replace publication", async () => {
	const root = await temp.mkdtemp(path.join(tmpdir(), "gjc-header-receipt-"));
	const final = path.join(root, "final.jsonl");
	const move = native.renameNoReplacePathAsync;
	let survivor: string | undefined;
	using _hook = spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
		const result = await move(...args);
		if (result.ok && args[1].endsWith(".jsonl")) {
			survivor = args[1];
			advanceCtime(survivor);
		}
		return result;
	});
	await expect(SessionManager.openStaged(final)).rejects.toThrow("managed_publish_identity_mismatch");
	if (!survivor) throw new Error("Header publication was not observed");
	expect(await readFile(survivor, "utf8")).toContain('"type":"session"');
	await expect(stat(final)).rejects.toMatchObject({ code: "ENOENT" });
});

it("never adopts a foreign append after the locked writer took its terminal stat", async () => {
	const { manager } = await candidate(false, false);
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing staging path");
	const before = await stat(file, { bigint: true });
	const fstat = fs.fstatSync;
	let changed = false;
	using _hook = spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: fs.StatOptions) => {
		const observed = fstat(fd, options);
		if (!changed && observed.ino === before.ino && observed.size > before.size) {
			changed = true;
			fs.appendFileSync(file, "foreign\n");
		}
		return observed;
	}) as typeof fs.fstatSync);
	manager.appendSessionInit(metadata);
	expect(changed).toBe(true);
	await expect(manager.discardStaged()).rejects.toThrow("Staged session cleanup failed");
	expect(await readFile(file, "utf8")).toEndWith("foreign\n");
});

for (const change of ["replacement", "ctime"] as const) {
	it(`leaves the header source in place after ${change} before the move worker`, async () => {
		const root = await temp.mkdtemp(path.join(tmpdir(), "gjc-header-worker-"));
		const move = native.renameNoReplacePathAsync;
		let source = "";
		let header = "";
		let bytes: Buffer | undefined;
		let survivor: fs.BigIntStats | undefined;
		using _hook = spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
			if (args[1].endsWith(".jsonl")) {
				[source, header] = args;
				bytes = await readFile(source);
				const before = await stat(source, { bigint: true });
				if (change === "replacement") await replaceWithCopy(source);
				else advanceCtime(source);
				const after = await stat(source, { bigint: true });
				if (change === "replacement") expect(after.ino).not.toBe(before.ino);
				else expect(after.ctimeNs).not.toBe(before.ctimeNs);
				survivor = after;
			}
			return move(...args);
		});
		await expect(SessionManager.openStaged(path.join(root, "final.jsonl"))).rejects.toThrow();
		if (!survivor || !bytes) throw new Error("Header source mutation did not run");
		await expect(stat(header)).rejects.toMatchObject({ code: "ENOENT" });
		expect((await readFile(source)).equals(bytes)).toBe(true);
		expect(await stat(source, { bigint: true })).toMatchObject({ ino: survivor.ino, ctimeNs: survivor.ctimeNs });
	});

	it(`checks the original staging generation inside the move worker after ${change}`, async () => {
		const { manager, final } = await candidate(false);
		const staged = manager.getSessionFile();
		if (!staged) throw new Error("Missing staging path");
		const move = native.renameNoReplacePathAsync;
		let survivor: Buffer | undefined;
		using _hook = spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
			if (args[1] === final) {
				const bytes = await readFile(staged);
				if (change === "replacement") await replaceWithCopy(staged);
				else {
					const before = await stat(staged, { bigint: true });
					advanceCtime(staged);
					expect((await stat(staged, { bigint: true })).ctimeNs).not.toBe(before.ctimeNs);
				}
				survivor = bytes;
			}
			return move(...args);
		});
		await expect(manager.commitStaged(deferred)).rejects.toThrow();
		if (!survivor) throw new Error("Staging mutation did not run");
		await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
		expect((await readFile(staged)).equals(survivor)).toBe(true);
	});
}

it.skipIf(process.platform !== "darwin")("does not adopt ctime drift after a managed append exchange", async () => {
	const { manager, final, payload } = await candidate(true);
	await manager.commitStaged(deferred);
	const replace = native.exactReplaceOwnerOnlyPath;
	let changed = false;
	using _hook = spyOn(native, "exactReplaceOwnerOnlyPath").mockImplementation((...args) => {
		const outcome = replace(...args);
		if (outcome.ok && args[1] === final) {
			advanceCtime(final);
			changed = true;
		}
		return outcome;
	});
	expect(() => manager.appendSessionInit(metadata)).toThrow();
	expect(changed).toBe(true);
	await expect(manager.rollbackCommittedStaged()).rejects.toThrow();
	expect(fs.existsSync(final)).toBe(true);
	expect(await payload()).toBe("candidate payload");
});

it("keeps only the collision error when the unpublished staging name is already absent", async () => {
	const { manager, final, payload } = await candidate(false);
	const staged = manager.getSessionFile();
	if (!staged) throw new Error("Missing staging path");
	await writeFile(final, "other", { mode: 0o600, flag: "wx" });
	const publish = native.renameNoReplacePathAsync;
	let collision: string | undefined;
	const hook = spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
		const receipt = await publish(...args);
		if (!receipt.ok && args[1] === final) {
			collision = receipt.code;
			await unlink(staged);
		}
		return receipt;
	});
	try {
		const error = await manager.commitStaged(deferred).catch((cause: unknown) => cause);
		expect(collision).toBeDefined();
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(collision!);
	} finally {
		hook.mockRestore();
	}
	await manager.discardStaged();
	await manager.discardStaged();
	expect(await readFile(final, "utf8")).toBe("other");
	expect(await payload()).toBeUndefined();
});

it("uses the recorded move source rather than a later policy read for managed collision cleanup", async () => {
	const { manager, store, final, payload } = await candidate(true);
	const staged = manager.getSessionFile();
	if (!store || !staged) throw new Error("Missing managed staging");
	await writeFile(final, "other", { mode: 0o600, flag: "wx" });
	const move = store.moveFileNoReplace.bind(store);
	let collision: unknown;
	using removals = spyOn(ManagedSessionDescendantStore.prototype, "removeExpected");
	using publication = spyOn(store, "moveFileNoReplace").mockImplementation(async (...args) => {
		try {
			return await move(...args);
		} catch (error) {
			collision = error;
			throw error;
		}
	});
	const failure = await manager.commitStaged(deferred).catch((error: unknown) => error);
	expect(collision).toBeInstanceOf(Error);
	expect(failure).toBe(collision);
	// Discard reads the transcript around writer shutdown for policy checks.
	// Neither read can replace the snapshot supplied to the failed move.
	const source = publication.mock.calls[0]![2];
	const retired = removals.mock.calls.filter(([name]) => name === path.basename(staged));
	expect(retired).toHaveLength(1);
	expect(retired[0]![1]).toBe(source);
	await expect(readFile(staged)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await readFile(final, "utf8")).toBe("other");
	expect(await payload()).toBeUndefined();
});

it("keeps the managed predecessor through the second append check", async () => {
	const { manager, store, final, payload } = await candidate(true);
	if (!store) throw new Error("Missing managed store");
	await manager.commitStaged(deferred);
	const bytes = await readFile(final);
	const append = store.appendExpectedSync.bind(store);
	let changed = false;
	using hook = spyOn(store, "appendExpectedSync").mockImplementation((...args) => {
		advanceCtime(final);
		changed = true;
		return append(...args);
	});
	expect(() => manager.appendSessionInit(metadata)).toThrow();
	expect(hook).toHaveBeenCalledTimes(1);
	expect(changed).toBe(true);
	expect(await readFile(final)).toEqual(bytes);
	expect(await payload()).toBe("candidate payload");
});

it("revokes managed writes and artifact access before withdrawal can re-enter", async () => {
	const { manager, store, final, payload } = await candidate(true);
	if (!store) throw new Error("Missing managed store");
	await manager.commitStaged(deferred);
	const remove = store.removeExpected.bind(store);
	let observed = false;
	using _hook = spyOn(store, "removeExpected").mockImplementation((relative, expected, kind) => {
		if (relative === path.basename(final)) {
			observed = true;
			expect(manager.getArtifactManager()).toBeNull();
			expect(() => manager.appendSessionInit(metadata)).toThrow("staged_session_write_refused");
		}
		remove(relative, expected, kind);
	});
	await manager.rollbackCommittedStaged();
	expect(observed).toBe(true);
	await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await payload()).toBeUndefined();
});

for (const managed of [false, true]) {
	describe(managed ? "managed staged transcript" : "path staged transcript", () => {
		for (const change of ["replacement", "missing", "ctime", "ctime after append"]) {
			it(`protects pre-publication append against ${change}`, async () => {
				const { manager } = await candidate(managed, change === "ctime after append");
				const file = manager.getSessionFile();
				if (!file) throw new Error("Missing staging path");
				if (change === "missing") {
					await rename(file, `${file}.retired`);
					expect(() => manager.appendSessionInit(metadata)).toThrow();
					await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
					return;
				}
				const bytes = await readFile(file);
				const before = await stat(file, { bigint: true });
				if (change === "replacement") await replaceWithCopy(file);
				else advanceCtime(file);
				const successor = await stat(file, { bigint: true });
				if (change === "replacement") expect(successor.ino).not.toBe(before.ino);
				else expect(successor.ctimeNs).not.toBe(before.ctimeNs);
				expect(() => manager.appendSessionInit(metadata)).toThrow();
				expect(await readFile(file)).toEqual(bytes);
				expect(await stat(file, { bigint: true })).toMatchObject({
					ino: successor.ino,
					mode: successor.mode,
					ctimeNs: successor.ctimeNs,
				});
			});
		}

		for (const published of [false, true]) {
			it(`blocks live picker writes before finalization (published=${published})`, async () => {
				const { manager } = await candidate(managed);
				if (published) await manager.commitStaged(deferred);
				const file = manager.getSessionFile();
				if (!file) throw new Error("Missing transcript");
				const bytes = await readFile(file);
				const row = {
					path: file,
					id: manager.getSessionId(),
					cwd: manager.getCwd(),
					starred: false,
					created: new Date(),
					modified: new Date(),
					messageCount: 0,
					size: bytes.length,
					firstMessage: "",
					allMessagesText: "",
				};
				await expect(manager.setSessionStarredForPicker(row, true)).rejects.toThrow("staged_session_write_refused");
				expect(await readFile(file)).toEqual(bytes);
			});
		}

		it("refuses pre-publication model promotion over a successor", async () => {
			const { manager } = await candidate(managed, false);
			const file = manager.getSessionFile();
			if (!file) throw new Error("Missing staging path");
			const selection = await manager.stageDefaultModelSelection("provider/model", "high");
			try {
				expect(selection.tempPath).toBeUndefined();
				const bytes = await replaceWithCopy(file);
				const successor = await stat(file, { bigint: true });
				expect(manager.promoteDefaultModelSelection(selection).kind).toBe("not_promoted");
				expect(await readFile(file)).toEqual(bytes);
				expect((await stat(file, { bigint: true })).ino).toBe(successor.ino);
			} finally {
				await manager.discardDefaultModelSelectionStage(selection);
			}
		});

		it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
			"refuses an identical replacement before remap can bind its successor",
			async () => {
				const { manager, final } = await candidate(managed);
				const staged = manager.getSessionFile();
				if (!staged) throw new Error("Missing staging path");
				let survivor: Buffer | undefined;
				function substitute() {
					survivor = fs.readFileSync(staged!);
					fs.writeFileSync(`${staged}.next`, survivor, { flag: "wx", mode: 0o600 });
					fs.renameSync(`${staged}.next`, staged!);
				}
				const replace = native.exactReplaceOwnerOnlyPath;
				const retained = native.RecoveryFsRoot.prototype.replaceManaged;
				using _path = spyOn(native, "exactReplaceOwnerOnlyPath").mockImplementation((...args) => {
					const outcome = replace(...args);
					if (outcome.ok && args[1] === staged) substitute();
					return outcome;
				});
				using _retained = spyOn(native.RecoveryFsRoot.prototype, "replaceManaged").mockImplementation(function (
					this: native.RecoveryFsRoot,
					...args
				) {
					const outcome = retained.apply(this, args);
					if (outcome.ok && path.basename(args[0]) === path.basename(staged)) substitute();
					return outcome;
				});
				await expect(manager.commitStaged(deferred)).rejects.toThrow();
				if (!survivor) throw new Error("Staging mutation did not run");
				expect((await readFile(staged)).equals(survivor)).toBe(true);
				await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
			},
		);

		for (const collision of [false, true]) {
			it(`refuses an identical staging successor before ${collision ? "collision" : "publication"}`, async () => {
				const { manager, final, payload } = await candidate(managed);
				const staged = manager.getSessionFile();
				if (!staged) throw new Error("Missing staging path");
				if (collision) await writeFile(final, "other", { mode: 0o600, flag: "wx" });
				const remap = manager.remapStagedArtifactReferences.bind(manager);
				let successor: Buffer | undefined;
				using _hook = spyOn(manager, "remapStagedArtifactReferences").mockImplementation(async map => {
					await remap(map);
					successor = await replaceWithCopy(staged);
				});
				await expect(manager.commitStaged(deferred)).rejects.toThrow("Staged publication and cleanup both failed");
				if (!successor) throw new Error("Artifact remap did not run");
				await expect(manager.discardStaged()).rejects.toThrow("Staged session cleanup failed");
				expect((await readFile(staged)).equals(successor)).toBe(true);
				if (collision) expect(await readFile(final, "utf8")).toBe("other");
				else await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
				expect(await payload()).toBeUndefined();
			});
		}

		for (const change of ["rewrite", "ctime only", "ctime after refresh"]) {
			it(`refuses a same-inode predecessor change before session_init: ${change}`, async () => {
				const { manager, final, payload } = await candidate(managed);
				await manager.commitStaged(deferred);
				if (change === "ctime after refresh") {
					manager.appendSessionInit(metadata);
					await manager.refreshStagedCommitSnapshot();
				}
				const bytes = await readFile(final);
				const before = await stat(final, { bigint: true });
				if (change === "rewrite") {
					await writeFile(final, bytes);
					await utimes(final, before.atime, before.mtime);
					if ((await stat(final, { bigint: true })).ctimeNs === before.ctimeNs) advanceCtime(final);
				} else {
					// utimes can round nanoseconds. Isolate ctime drift with the exact original mtime.
					advanceCtime(final);
				}
				const after = await stat(final, { bigint: true });
				expect(after.ino).toBe(before.ino);
				if (change !== "rewrite") expect(after.mtimeNs).toBe(before.mtimeNs);
				expect(after.ctimeNs).not.toBe(before.ctimeNs);
				expect(() => manager.appendSessionInit(metadata)).toThrow();
				expect(await readFile(final)).toEqual(bytes);
				expect(await payload()).toBe("candidate payload");
			});
		}

		it("withdraws the same file after the executor's session_init append", async () => {
			const { manager, final, payload } = await candidate(managed);
			await manager.commitStaged(deferred);
			expect(await payload()).toBe("candidate payload");
			manager.appendSessionInit(metadata);
			await manager.refreshStagedCommitSnapshot();
			expect(await readFile(final, "utf8")).toContain("accepted");
			await manager.rollbackCommittedStaged();
			await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await payload()).toBeUndefined();
		});

		for (const deferArtifactFinalize of [false, true]) {
			it(`cannot withdraw after ${deferArtifactFinalize ? "deferred" : "immediate"} finalization`, async () => {
				const { manager, final, payload } = await candidate(managed);
				await manager.commitStaged({ deferArtifactFinalize });
				if (deferArtifactFinalize) {
					manager.appendSessionInit(metadata);
					await manager.refreshStagedCommitSnapshot();
					manager.finalizeStagedCommit();
				}
				const visible = await readFile(final);
				await manager.rollbackCommittedStaged();
				expect(await readFile(final)).toEqual(visible);
				expect(await payload()).toBe("candidate payload");
			});
		}

		it("does not append session_init to a successor installed before metadata publication", async () => {
			const { manager, final, payload } = await candidate(managed);
			await manager.commitStaged(deferred);
			const successor = await replaceWithCopy(final);
			expect(() => manager.appendSessionInit(metadata)).toThrow();
			expect(await readFile(final)).toEqual(successor);
			expect(await payload()).toBe("candidate payload");
		});

		it("does not recreate a missing transcript on a deferred metadata write", async () => {
			const { manager, final, payload } = await candidate(managed);
			await manager.commitStaged(deferred);
			await rename(final, `${final}.retired`);
			expect(() => manager.appendSessionInit(metadata)).toThrow();
			await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await payload()).toBe("candidate payload");
		});

		for (const missing of [false, true]) {
			it(`refuses deferred model promotion over a ${missing ? "missing file" : "successor"}`, async () => {
				const { manager, final, payload } = await candidate(managed);
				await manager.commitStaged(deferred);
				const selection = await manager.stageDefaultModelSelection("provider/model", "high");
				try {
					const successor = missing ? undefined : await replaceWithCopy(final);
					if (missing) await rename(final, `${final}.retired`);
					expect(manager.promoteDefaultModelSelection(selection).kind).toBe("not_promoted");
					if (!successor) await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
					else expect(await readFile(final)).toEqual(successor);
					expect(await payload()).toBe("candidate payload");
				} finally {
					await manager.discardDefaultModelSelectionStage(selection);
				}
			});
		}

		it("revokes previously staged model writes and parent artifact access on withdrawal", async () => {
			const { manager, final, payload } = await candidate(managed);
			await manager.commitStaged(deferred);
			const artifacts = manager.getArtifactManager();
			if (!artifacts || !manager.isArtifactManagerAuthorized(artifacts))
				throw new Error("Expected publication authority");
			const selection = await manager.stageDefaultModelSelection("provider/model", "high");
			try {
				await manager.rollbackCommittedStaged();
				expect(manager.promoteDefaultModelSelection(selection).kind).toBe("not_promoted");
				await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
				expect(await payload()).toBeUndefined();
				expect(manager.getArtifactManager()).toBeNull();
				expect(manager.isArtifactManagerAuthorized(artifacts)).toBe(false);
				await expect(manager.ensureArtifactManager()).rejects.toThrow("staged_session_write_refused");
			} finally {
				await manager.discardDefaultModelSelectionStage(selection);
			}
		});

		for (const reuse of [false, true]) {
			it(`blocks writes to the ${reuse ? "reused" : "missing"} staging name while awaiting the move receipt`, async () => {
				const { manager, store, final } = await candidate(managed);
				const staged = manager.getSessionFile();
				if (!staged) throw new Error("Missing staging path");
				let inspected = false;
				const beforeReceipt = async () => {
					const bytes = await readFile(final);
					if (reuse) await writeFile(staged, bytes, { mode: 0o600, flag: "wx" });
					expect(() => manager.appendSessionInit(metadata)).toThrow("staged_session_write_refused");
					expect(manager.getArtifactManager()).toBeNull();
					if (reuse) expect(await readFile(staged)).toEqual(bytes);
					else await expect(readFile(staged)).rejects.toMatchObject({ code: "ENOENT" });
					inspected = true;
				};
				const move = store?.moveFileNoReplace.bind(store);
				const publish = native.renameNoReplacePathAsync;
				const hook =
					store && move
						? spyOn(store, "moveFileNoReplace").mockImplementation(async (...args) => {
								const receipt = await move(...args);
								await beforeReceipt();
								return receipt;
							})
						: spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
								const receipt = await publish(...args);
								if (receipt.ok && args[1] === final) await beforeReceipt();
								return receipt;
							});
				try {
					await manager.commitStaged(deferred);
				} finally {
					hook.mockRestore();
				}
				expect(inspected).toBe(true);
				manager.appendSessionInit(metadata);
				await manager.refreshStagedCommitSnapshot();
				expect(await readFile(final, "utf8")).toContain("accepted");
				await manager.rollbackCommittedStaged();
			});
		}

		it("cannot branch from an unpublished, provisional or withdrawn artifact reference", async () => {
			const { manager } = await candidate(managed);
			const leaf = manager.getLeafId();
			if (!leaf) throw new Error("Missing artifact leaf");
			const assertRefused = async () => {
				const directory = manager.getSessionDir();
				const transcripts = async () => (await readdir(directory)).filter(name => name.endsWith(".jsonl")).sort();
				const before = await transcripts();
				await expect(manager.prepareBranchedSession(leaf)).rejects.toThrow("staged_session_write_refused");
				expect(() => manager.createBranchedSession(leaf)).toThrow("staged_session_write_refused");
				expect(await transcripts()).toEqual(before);
			};
			await assertRefused();
			await manager.commitStaged(deferred);
			await assertRefused();
			await manager.rollbackCommittedStaged();
			await assertRefused();
		});

		it("cannot fork a provisional or withdrawn transcript from resident entries", async () => {
			const { manager, final } = await candidate(managed);
			await manager.commitStaged(deferred);
			await expect(manager.fork()).rejects.toThrow("staged_session_write_refused");
			await manager.rollbackCommittedStaged();
			await expect(manager.fork()).rejects.toThrow("staged_session_write_refused");
			await expect(manager.copyArtifactsForFork(final, `${final}.copy.jsonl`)).rejects.toThrow(
				"staged_session_write_refused",
			);
		});

		it("does not recreate a withdrawn transcript during a later append or flush", async () => {
			const { manager, final, payload } = await candidate(managed);
			await manager.commitStaged(deferred);
			manager.appendSessionInit(metadata);
			await manager.refreshStagedCommitSnapshot();
			await manager.rollbackCommittedStaged();
			expect(() => manager.appendSessionInit(metadata)).toThrow("staged_session_write_refused");
			await manager.flush();
			await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await payload()).toBeUndefined();
		});

		for (const refresh of [false, true]) {
			it(`preserves an owner-only identical successor during ${refresh ? "refresh" : "rollback"}`, async () => {
				const { manager, final, payload } = await candidate(managed);
				await manager.commitStaged(deferred);
				if (refresh) manager.appendSessionInit(metadata);
				const successor = await replaceWithCopy(final);
				if (refresh) await expect(manager.refreshStagedCommitSnapshot()).rejects.toThrow();
				else await expect(manager.rollbackCommittedStaged()).rejects.toThrow();
				await manager.rollbackCommittedStaged();
				await manager.discardStaged();
				expect(await readFile(final)).toEqual(successor);
				expect(await payload()).toBe("candidate payload");
			});
		}

		it("does not adopt a foreign append on the same file", async () => {
			const { manager, final, payload } = await candidate(managed);
			await manager.commitStaged(deferred);
			manager.appendSessionInit(metadata);
			await appendFile(final, "foreign\n");
			await expect(manager.refreshStagedCommitSnapshot()).rejects.toThrow();
			await manager.rollbackCommittedStaged();
			expect(await readFile(final, "utf8")).toContain("foreign");
			expect(await payload()).toBe("candidate payload");
		});

		it("preserves an identical staging successor installed before a collision receipt", async () => {
			const { manager, store, final, payload } = await candidate(managed);
			const staged = manager.getSessionFile();
			if (!staged) throw new Error("Missing staging path");
			await writeFile(final, "other", { mode: 0o600, flag: "wx" });
			let successor: Buffer<ArrayBuffer> | undefined;
			const move = store?.moveFileNoReplace.bind(store);
			const publish = native.renameNoReplacePathAsync;
			const hook =
				store && move
					? spyOn(store, "moveFileNoReplace").mockImplementation(async (...args) => {
							try {
								return await move(...args);
							} catch (error) {
								successor = await replaceWithCopy(staged);
								throw error;
							}
						})
					: spyOn(native, "renameNoReplacePathAsync").mockImplementation(async (...args) => {
							const receipt = await publish(...args);
							if (!receipt.ok && args[1] === final) successor = await replaceWithCopy(staged);
							return receipt;
						});
			try {
				await expect(manager.commitStaged(deferred)).rejects.toThrow("Staged publication and cleanup both failed");
			} finally {
				hook.mockRestore();
			}
			if (!successor) throw new Error("Collision did not reach the replacement hook");
			expect(await readFile(staged)).toEqual(successor);
			await expect(manager.discardStaged()).rejects.toThrow("Staged session cleanup failed");
			expect(await readFile(staged)).toEqual(successor);
			expect(await readFile(final, "utf8")).toBe("other");
			expect(await payload()).toBeUndefined();
		});

		it("compensates artifacts on definite final name collision", async () => {
			const { manager, final, payload } = await candidate(managed);
			await writeFile(final, "other", { mode: 0o600, flag: "wx" });
			await expect(manager.commitStaged(deferred)).rejects.toThrow();
			expect(() => manager.appendSessionInit(metadata)).toThrow("staged_session_write_refused");
			expect(manager.getArtifactManager()).toBeNull();
			expect(await readFile(final, "utf8")).toBe("other");
			expect(await payload()).toBeUndefined();
		});
	});
}

it("serializes discard behind a managed move without reclaiming the reused staging name", async () => {
	const { manager, store, final, payload } = await candidate(true);
	const staged = manager.getSessionFile();
	if (!store || !staged) throw new Error("Missing managed staging");
	const move = store.moveFileNoReplace.bind(store);
	let discard: Promise<void> | undefined;
	let successor: Buffer<ArrayBuffer> | undefined;
	const hook = spyOn(store, "moveFileNoReplace").mockImplementation(async (...args) => {
		const snapshot = await move(...args);
		successor = await readFile(final);
		await writeFile(staged, successor, { mode: 0o600, flag: "wx" });
		discard = manager.discardStaged();
		return snapshot;
	});
	try {
		await manager.commitStaged(deferred);
		await discard;
	} finally {
		hook.mockRestore();
	}
	expect(discard).toBeDefined();
	if (!successor) throw new Error("Staging name was not reused");
	expect(await readFile(staged)).toEqual(successor);
	expect(await payload()).toBe("candidate payload");
	await manager.rollbackCommittedStaged();
	await expect(readFile(final)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await readFile(staged)).toEqual(successor);
	expect(await payload()).toBeUndefined();
});

it("latches a failed withdrawal before artifact compensation", async () => {
	const { manager, store, final, payload } = await candidate(true);
	if (!store) throw new Error("Missing store");
	await manager.commitStaged(deferred);
	const remove = spyOn(store, "removeExpected").mockImplementation(() => {
		throw new Error("injected removal failure");
	});
	try {
		await expect(manager.rollbackCommittedStaged()).rejects.toThrow("injected removal failure");
	} finally {
		remove.mockRestore();
	}
	await manager.rollbackCommittedStaged();
	await manager.discardStaged();
	expect(() => manager.appendSessionInit(metadata)).toThrow("staged_session_write_refused");
	expect(await readFile(final, "utf8")).toContain("artifact://");
	expect(await payload()).toBe("candidate payload");
});

it("never authorizes commit compensation from a successor found after a managed move", async () => {
	const { manager, store, final, payload } = await candidate(true);
	if (!store) throw new Error("Missing store");
	const move = store.moveFileNoReplace.bind(store);
	let successor: Buffer | undefined;
	const replace = spyOn(store, "moveFileNoReplace").mockImplementation(async (...args) => {
		const snapshot = await move(...args);
		successor = await replaceWithCopy(final);
		return snapshot;
	});
	try {
		await expect(manager.commitStaged(deferred)).rejects.toThrow();
	} finally {
		replace.mockRestore();
	}
	await manager.discardStaged();
	if (!successor) throw new Error("Managed move did not reach the replacement hook");
	expect((await readFile(final)).equals(successor)).toBe(true);
	expect(await payload()).toBe("candidate payload");
});
