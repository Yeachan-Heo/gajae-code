import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { TempDir } from "@gajae-code/utils";
import { isEmbeddedWriteUncertain } from "../../src/sdk/embedding";
import { ManagedSessionDescendantStore } from "../../src/session/internal/managed-session-storage";
import {
	SessionManager,
	SessionManagerTestHooks,
	type TranscriptSnapshotHandle,
} from "../../src/session/session-manager";
import {
	FileSessionStorage,
	type SessionStorage,
	type SessionStorageWriterOpenOptions,
	type StagedStreamingWriter,
} from "../../src/session/session-storage";

function replaceFileWithSameBytes(target: string, openSync: typeof fs.openSync = fs.openSync): Buffer {
	const readFd = openSync(target, fs.constants.O_RDONLY);
	let bytes: Buffer;
	try {
		const chunks: Buffer[] = [];
		const buffer = Buffer.alloc(64 * 1024);
		for (;;) {
			const count = fs.readSync(readFd, buffer, 0, buffer.length, null);
			if (count === 0) break;
			chunks.push(Buffer.from(buffer.subarray(0, count)));
		}
		bytes = Buffer.concat(chunks);
	} finally {
		fs.closeSync(readFd);
	}
	const replacement = `${target}.replacement`;
	const writeFd = openSync(replacement, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
	try {
		let offset = 0;
		while (offset < bytes.length) {
			const count = fs.writeSync(writeFd, bytes, offset, bytes.length - offset);
			if (count === 0) throw new Error("short replacement write");
			offset += count;
		}
	} finally {
		fs.closeSync(writeFd);
	}
	fs.rmSync(target, { force: true });
	fs.renameSync(replacement, target);
	return bytes;
}

function injectPostPublicationReadbackFailure(options: { replaceWithSameBytes?: boolean } = {}) {
	const failure = new Error("destination_readback_failed");
	const realRename = native.renameNoReplacePath;
	let pendingTarget: string | undefined;
	let hit = false;
	let replacedTarget: string | undefined;
	let replacedBytes: Buffer | undefined;

	const renameSpy = vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) => {
		const result = realRename(source, destination);
		if (result.ok && String(destination).endsWith(".jsonl")) pendingTarget = String(destination);
		return result;
	});
	const realOpenSync = fs.openSync;
	const openSpy = vi.spyOn(fs, "openSync").mockImplementation(((
		pathname: fs.PathLike,
		flags?: fs.OpenMode,
		mode?: fs.Mode,
	) => {
		if (pendingTarget && typeof pathname === "string" && pathname === pendingTarget) {
			const target = pendingTarget;
			pendingTarget = undefined;
			hit = true;
			if (options.replaceWithSameBytes) {
				replacedBytes = replaceFileWithSameBytes(target, realOpenSync);
				replacedTarget = target;
			}
			throw failure;
		}
		return realOpenSync(pathname, flags ?? "r", mode);
	}) as typeof fs.openSync);

	return {
		failure,
		renameSpy,
		openSpy,
		hit: () => hit,
		replacedTarget: () => replacedTarget,
		replacedBytes: () => replacedBytes,
	};
}

async function createSourceSession(
	root: string,
	destination: string | ReturnType<typeof SessionManager.managedDestination>,
	options: { compacted?: boolean; storage?: SessionStorage } = {},
) {
	const session = SessionManager.create(root, destination, options.storage);
	const keptId = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	if (options.compacted) session.appendCompaction("compacted", "short", keptId, 1000);
	await session.ensureOnDisk();
	await session.flush();
	const sourceFile = session.getSessionFile();
	if (!sourceFile) throw new Error("Expected source session file");
	return { session, sourceFile };
}

function transcriptJsonlNames(dir: string): string[] {
	return fs
		.readdirSync(dir)
		.filter(entry => entry.endsWith(".jsonl"))
		.sort();
}

class HidingPublicationIdentityStorage extends FileSessionStorage {
	override openStagedWriter(filePath: string, options?: SessionStorageWriterOpenOptions): StagedStreamingWriter {
		const writer = super.openStagedWriter(filePath, options);
		return {
			writeLine: bytes => writer.writeLine(bytes),
			seekToLine: ordinal => writer.seekToLine(ordinal),
			patchLine: (ordinal, bytes) => writer.patchLine(ordinal, bytes),
			flush: () => writer.flush(),
			fsync: () => writer.fsync(),
			closeSync: () => writer.closeSync(),
			publishNoReplace: () => writer.publishNoReplace(),
		};
	}
}

class IdentityLessExactCleanupStorage extends FileSessionStorage {
	override openStagedWriter(filePath: string, options?: SessionStorageWriterOpenOptions): StagedStreamingWriter {
		const writer = super.openStagedWriter(filePath, options);
		return {
			writeLine: bytes => writer.writeLine(bytes),
			seekToLine: ordinal => writer.seekToLine(ordinal),
			patchLine: (ordinal, bytes) => writer.patchLine(ordinal, bytes),
			flush: () => writer.flush(),
			fsync: () => writer.fsync(),
			closeSync: () => writer.closeSync(),
			publishNoReplace: () => writer.publishNoReplace(),
			unlinkPublishedExactSync: (expectedSha256: string) =>
				writer.unlinkPublishedExactSync?.(expectedSha256) ?? false,
		};
	}
}

function createIdentityLessFileAdapter(options: { conditionalCleanup: boolean; rangeRead?: boolean }): SessionStorage {
	const fileStorage = new FileSessionStorage();
	return new Proxy(fileStorage, {
		getPrototypeOf: () => null,
		get(target, property) {
			if (property === "readRangeSync" && options.rangeRead === false) return undefined;
			if (property === "openStagedWriter") {
				return (filePath: string, writerOptions?: SessionStorageWriterOpenOptions): StagedStreamingWriter => {
					const writer = target.openStagedWriter(filePath, writerOptions);
					return {
						writeLine: bytes => writer.writeLine(bytes),
						seekToLine: ordinal => writer.seekToLine(ordinal),
						patchLine: (ordinal, bytes) => writer.patchLine(ordinal, bytes),
						flush: () => writer.flush(),
						fsync: () => writer.fsync(),
						closeSync: () => writer.closeSync(),
						publishNoReplace: () => writer.publishNoReplace(),
						...(options.conditionalCleanup
							? {
									unlinkPublishedExactSync: (expectedSha256: string) =>
										writer.unlinkPublishedExactSync?.(expectedSha256) ?? false,
								}
							: {}),
					};
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as SessionStorage;
}

type ForkReadbackOperation = "fork" | "forkFromCaptured" | "forkFrom" | "forkFromCapturedBounded";

async function exerciseForkReadbackFailure(options: {
	operation: ForkReadbackOperation;
	kind: "explicit" | "managed";
	replacement: boolean;
}): Promise<void> {
	const tag = `${options.operation}-${options.kind}-${options.replacement ? "replaced" : "removed"}`;
	using tempDir = TempDir.createSync(`@gjc-fork-${tag}-`);
	const root = tempDir.path();
	const destination = options.kind === "managed" ? SessionManager.managedDestination(root, root) : root;
	const compacted = options.operation === "forkFrom" || options.operation === "forkFromCapturedBounded";
	const { session, sourceFile } = await createSourceSession(root, destination, { compacted });
	let oldSessionFile: string | undefined;
	let handle: TranscriptSnapshotHandle | undefined;
	let sourceClosed = false;
	let run: () => Promise<unknown>;
	if (options.operation === "fork") {
		oldSessionFile = session.getSessionFile();
		if (!oldSessionFile) throw new Error("Expected source session file");
		run = () => session.fork();
	} else {
		await session.close();
		sourceClosed = true;
		if (options.operation === "forkFrom") {
			run = () =>
				SessionManager.forkFrom(sourceFile, root, destination, new FileSessionStorage(), "copy-retain", "enabled");
		} else {
			const captured = SessionManager.captureTranscriptStrict(sourceFile);
			if (captured.kind !== "captured") throw new Error(`Expected captured transcript: ${captured.reason}`);
			handle = captured.snapshot;
			run = () =>
				SessionManager.forkFromCaptured(
					captured.snapshot,
					root,
					destination,
					"copy-retain",
					compacted ? "enabled" : "shadow",
				);
		}
	}
	const injection = injectPostPublicationReadbackFailure({ replaceWithSameBytes: options.replacement });
	try {
		if (options.replacement) {
			let error: unknown;
			try {
				await run();
			} catch (caught) {
				error = caught;
			}
			expect(injection.hit()).toBe(true);
			expect(error).toBeInstanceOf(Error);
			const expectedWrap =
				options.operation === "forkFromCaptured"
					? "Failed to clean up fork destination"
					: "Failed to clean up fork publication";
			expect((error as Error).message).toContain(expectedWrap);
			expect((error as Error).cause).toBe(injection.failure);
			const target = injection.replacedTarget();
			if (!target) throw new Error("Expected replaced fork transcript");
			expect(fs.existsSync(target)).toBe(true);
			expect(fs.readFileSync(target, "utf8")).toBe(injection.replacedBytes()!.toString("utf8"));
			expect(fs.existsSync(sourceFile)).toBe(true);
			if (oldSessionFile) expect(session.getSessionFile()).toBe(oldSessionFile);
		} else {
			await expect(run()).rejects.toThrow(injection.failure.message);
			expect(injection.hit()).toBe(true);
			expect(transcriptJsonlNames(path.dirname(sourceFile))).toEqual([path.basename(sourceFile)]);
			if (oldSessionFile) expect(session.getSessionFile()).toBe(oldSessionFile);
		}
	} finally {
		injection.renameSpy.mockRestore();
		injection.openSpy.mockRestore();
		handle?.close();
		if (!sourceClosed) await session.close();
	}
}

function fileAdapter(): SessionStorage {
	return new Proxy(new FileSessionStorage(), {
		getPrototypeOf: () => null,
		get(target, property) {
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("SessionManager fork transcript post-publication failures", () => {
	afterEach(() => {
		SessionManagerTestHooks.afterForkTranscriptPublished = undefined;
		vi.restoreAllMocks();
	});

	for (const managed of [false, true]) {
		it(`retains the bounded captured writer's identity after same-byte replacement (managed=${managed})`, async () => {
			using dir = TempDir.createSync("@gjc-bounded-fork-receipt-");
			const root = dir.path();
			const destination = managed ? SessionManager.managedDestination(root, root) : root;
			const { session, sourceFile } = await createSourceSession(root, destination, { compacted: true });
			await session.close();
			const capture = SessionManager.captureTranscriptStrict(sourceFile);
			if (capture.kind !== "captured") throw new Error(capture.reason);
			try {
				const result = await SessionManager.forkFromCaptured(
					capture.snapshot,
					root,
					destination,
					"copy-retain",
					"enabled",
				);
				if (result.kind !== "forked") throw new Error(result.reason);
				const fork = result.manager;
				try {
					const file = fork.getSessionFile();
					if (!file) throw new Error("Expected fork file");
					const { dev, ino, mtimeNs, size } = fs.statSync(file, { bigint: true });
					const bytes = replaceFileWithSameBytes(file);
					expect(fs.statSync(file, { bigint: true }).ino).not.toBe(ino);
					expect(fork.getForkPublication()).toMatchObject({
						file,
						managed,
						sessionId: fork.getSessionId(),
						identity: {
							dev,
							ino,
							mtimeNs,
							size: Number(size),
							sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
						},
					});
				} finally {
					await fork.close();
				}
			} finally {
				capture.snapshot.close();
			}
		});
	}

	it("retains a file writer receipt through a structural storage adapter", async () => {
		using dir = TempDir.createSync("@gjc-fork-adapter-receipt-");
		const root = fs.realpathSync(dir.path());
		const { session, sourceFile } = await createSourceSession(root, root);
		await session.close();
		const capture = SessionManager.captureTranscriptStrict(sourceFile, fileAdapter());
		if (capture.kind !== "captured") throw new Error(capture.reason);
		try {
			const result = await SessionManager.forkFromCaptured(capture.snapshot, root, root);
			if (result.kind !== "forked") throw new Error(result.reason);
			try {
				const file = result.manager.getSessionFile();
				if (!file) throw new Error("Expected a published file");
				const { dev, ino } = fs.statSync(file, { bigint: true });
				replaceFileWithSameBytes(file);
				expect(result.manager.getForkPublication()).toMatchObject({
					file,
					managed: false,
					sessionId: result.manager.getSessionId(),
					identity: { dev, ino },
				});
			} finally {
				await result.manager.close();
			}
		} finally {
			capture.snapshot.close();
		}
	});

	it("does not infer publication evidence from a readable path when the writer gives none", async () => {
		using dir = TempDir.createSync("@gjc-unproven-fork-");
		const root = dir.path();
		const { session, sourceFile } = await createSourceSession(root, root);
		await session.close();
		const capture = SessionManager.captureTranscriptStrict(sourceFile, new HidingPublicationIdentityStorage());
		if (capture.kind !== "captured") throw new Error(capture.reason);
		try {
			const result = await SessionManager.forkFromCaptured(capture.snapshot, root, root);
			if (result.kind !== "forked") throw new Error(result.reason);
			try {
				expect(result.manager.getForkPublication()).toBeUndefined();
			} finally {
				await result.manager.close();
			}
		} finally {
			capture.snapshot.close();
		}
	});

	for (const operation of ["fork", "forkFromCaptured", "forkFrom", "forkFromCapturedBounded"] as const) {
		for (const kind of ["explicit", "managed"] as const) {
			for (const replacement of [false, true]) {
				it(`${operation} ${replacement ? "preserves replacement" : "removes transcript"} on read-back failure (${kind})`, async () => {
					await exerciseForkReadbackFailure({ operation, kind, replacement });
				});
			}
		}
	}

	it("preserves a same-byte replacement when an explicit SessionStorage adapter delegates to a File writer", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-adapter-replaced-");
		const root = fs.realpathSync(tempDir.path());
		const adapter = fileAdapter();
		const { session, sourceFile } = await createSourceSession(root, root, { storage: adapter });
		const injection = injectPostPublicationReadbackFailure({ replaceWithSameBytes: true });
		try {
			let error: unknown;
			try {
				await session.fork();
			} catch (caught) {
				error = caught;
			}
			expect(injection.hit()).toBe(true);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("Failed to clean up fork publication");
			expect((error as Error).cause).toBe(injection.failure);
			const target = injection.replacedTarget();
			if (!target) throw new Error("Expected replaced fork transcript");
			expect(fs.existsSync(target)).toBe(true);
			expect(fs.readFileSync(target, "utf8")).toBe(injection.replacedBytes()!.toString("utf8"));
			expect(session.getSessionFile()).toBe(sourceFile);
		} finally {
			injection.renameSpy.mockRestore();
			injection.openSpy.mockRestore();
			await session.close();
		}
	});

	it("rolls back an identity-less non-file adapter publication without readRangeSync", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-nonfile-adapter-no-range-");
		const root = fs.realpathSync(tempDir.path());
		const created = await createSourceSession(root, root);
		await created.session.close();
		const sourceFile = created.sourceFile;
		const adapter = createIdentityLessFileAdapter({ conditionalCleanup: true, rangeRead: false });
		const session = await SessionManager.open(sourceFile, root, adapter);
		const hookFailure = new Error("post_publish_hook_failed");
		SessionManagerTestHooks.afterForkTranscriptPublished = () => {
			throw hookFailure;
		};
		try {
			let error: unknown;
			try {
				await session.fork();
			} catch (caught) {
				error = caught;
			}
			expect(error).toBe(hookFailure);
			expect(transcriptJsonlNames(root)).toEqual([path.basename(sourceFile)]);
			expect(session.getSessionFile()).toBe(sourceFile);
		} finally {
			SessionManagerTestHooks.afterForkTranscriptPublished = undefined;
			await session.close();
		}
	});

	it("rolls back an identity-less non-file adapter publication through the adapter", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-nonfile-adapter-");
		const root = fs.realpathSync(tempDir.path());
		const adapter = createIdentityLessFileAdapter({ conditionalCleanup: true });
		const { session, sourceFile } = await createSourceSession(root, root, { storage: adapter });
		const hookFailure = new Error("post_publish_hook_failed");
		SessionManagerTestHooks.afterForkTranscriptPublished = () => {
			throw hookFailure;
		};
		try {
			let error: unknown;
			try {
				await session.fork();
			} catch (caught) {
				error = caught;
			}
			expect(error).toBe(hookFailure);
			expect(transcriptJsonlNames(root)).toEqual([path.basename(sourceFile)]);
			expect(session.getSessionFile()).toBe(sourceFile);
		} finally {
			SessionManagerTestHooks.afterForkTranscriptPublished = undefined;
			await session.close();
		}
	});

	it("preserves a same-byte replacement during identity-less non-file adapter rollback", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-nonfile-adapter-replaced-");
		const root = fs.realpathSync(tempDir.path());
		const adapter = createIdentityLessFileAdapter({ conditionalCleanup: true });
		const { session, sourceFile } = await createSourceSession(root, root, { storage: adapter });
		const hookFailure = new Error("post_publish_hook_failed");
		let publishedTarget: string | undefined;
		const realRename = native.renameNoReplacePath;
		const renameSpy = vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) => {
			const result = realRename(source, destination);
			if (result.ok && String(destination).endsWith(".jsonl")) publishedTarget = String(destination);
			return result;
		});
		let replacementBytes: Buffer | undefined;
		SessionManagerTestHooks.afterForkTranscriptPublished = () => {
			if (!publishedTarget) throw new Error("Expected fork publication");
			replacementBytes = replaceFileWithSameBytes(publishedTarget);
			throw hookFailure;
		};
		try {
			let error: unknown;
			try {
				await session.fork();
			} catch (caught) {
				error = caught;
			}
			expect(publishedTarget).toBeDefined();
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("Failed to clean up fork publication");
			expect((error as Error).message).toContain("fork_transcript_changed");
			expect((error as Error).cause).toBe(hookFailure);
			expect(fs.existsSync(publishedTarget!)).toBe(true);
			expect(fs.readFileSync(publishedTarget!, "utf8")).toBe(replacementBytes!.toString("utf8"));
			expect(session.getSessionFile()).toBe(sourceFile);
		} finally {
			SessionManagerTestHooks.afterForkTranscriptPublished = undefined;
			renameSpy.mockRestore();
			await session.close();
		}
	});

	it("refuses path-based rollback when an identity-less non-file adapter exposes no conditional cleanup", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-nonfile-adapter-unconditional-");
		const root = fs.realpathSync(tempDir.path());
		const adapter = createIdentityLessFileAdapter({ conditionalCleanup: false });
		const { session, sourceFile } = await createSourceSession(root, root, { storage: adapter });
		const hookFailure = new Error("post_publish_hook_failed");
		SessionManagerTestHooks.afterForkTranscriptPublished = () => {
			throw hookFailure;
		};
		try {
			let error: unknown;
			try {
				await session.fork();
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("Failed to clean up fork publication");
			expect((error as Error).message).toContain("fork_transcript_identity_unavailable");
			expect((error as Error).cause).toBe(hookFailure);
			expect(transcriptJsonlNames(root)).toHaveLength(2);
			expect(session.getSessionFile()).toBe(sourceFile);
		} finally {
			SessionManagerTestHooks.afterForkTranscriptPublished = undefined;
			await session.close();
		}
	});

	it("rolls back an identity-less non-file adapter publication when publish throws after commit", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-nonfile-adapter-publish-throw-");
		const root = fs.realpathSync(tempDir.path());
		const created = await createSourceSession(root, root);
		await created.session.close();
		const sourceFile = created.sourceFile;
		const adapter = createIdentityLessFileAdapter({ conditionalCleanup: true });
		const session = await SessionManager.open(sourceFile, root, adapter);
		const injection = injectPostPublicationReadbackFailure();
		try {
			let error: unknown;
			try {
				await session.fork();
			} catch (caught) {
				error = caught;
			}
			expect(injection.hit()).toBe(true);
			expect(error).toBe(injection.failure);
			expect(transcriptJsonlNames(root)).toEqual([path.basename(sourceFile)]);
			expect(session.getSessionFile()).toBe(sourceFile);
		} finally {
			injection.renameSpy.mockRestore();
			injection.openSpy.mockRestore();
			await session.close();
		}
	});

	it("preserves a same-byte replacement when an identity-less non-file adapter publish throws after commit", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-nonfile-adapter-publish-replaced-");
		const root = fs.realpathSync(tempDir.path());
		const created = await createSourceSession(root, root);
		await created.session.close();
		const sourceFile = created.sourceFile;
		const adapter = createIdentityLessFileAdapter({ conditionalCleanup: true });
		const session = await SessionManager.open(sourceFile, root, adapter);
		const injection = injectPostPublicationReadbackFailure({ replaceWithSameBytes: true });
		try {
			let error: unknown;
			try {
				await session.fork();
			} catch (caught) {
				error = caught;
			}
			expect(injection.hit()).toBe(true);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("Failed to clean up fork publication");
			expect((error as Error).message).toContain("fork_transcript_changed");
			expect((error as Error).cause).toBe(injection.failure);
			const target = injection.replacedTarget();
			if (!target) throw new Error("Expected replaced fork transcript");
			expect(fs.existsSync(target)).toBe(true);
			expect(fs.readFileSync(target, "utf8")).toBe(injection.replacedBytes()!.toString("utf8"));
			expect(session.getSessionFile()).toBe(sourceFile);
		} finally {
			injection.renameSpy.mockRestore();
			injection.openSpy.mockRestore();
			await session.close();
		}
	});

	it("preserves a handed-off append across a failed fork and clears it on a successful fork", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-uncertain-");
		const root = fs.realpathSync(tempDir.path());
		const destination = SessionManager.managedDestination(root, root);
		const { session, sourceFile } = await createSourceSession(root, destination);
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync")
			.mockImplementationOnce(() => {
				throw new Error("EIO: uncertain append");
			});
		try {
			expect(() => session.appendMessage({ role: "user", content: "uncertain", timestamp: 2 })).toThrow(
				"uncertain append",
			);
		} finally {
			appendSpy.mockRestore();
		}
		expect(isEmbeddedWriteUncertain({ sessionManager: session })).toBe(true);

		SessionManagerTestHooks.afterForkTranscriptPublished = () => {
			throw new Error("fork_publish_failed");
		};
		try {
			await expect(session.fork()).rejects.toThrow("fork_publish_failed");
			expect(session.getSessionFile()).toBe(sourceFile);
			expect(isEmbeddedWriteUncertain({ sessionManager: session })).toBe(true);
		} finally {
			SessionManagerTestHooks.afterForkTranscriptPublished = undefined;
		}

		await session.fork();
		expect(isEmbeddedWriteUncertain({ sessionManager: session })).toBe(false);
		await session.close();
	});

	it("refuses hash-only deletion when a delegating writer hides publication identity getters", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-getterless-");
		const root = fs.realpathSync(tempDir.path());
		const storage = new HidingPublicationIdentityStorage();
		const { session, sourceFile } = await createSourceSession(root, root, { storage });
		const hookFailure = new Error("post_publish_hook_failed");
		let publishedTarget: string | undefined;
		const realRename = native.renameNoReplacePath;
		const renameSpy = vi.spyOn(native, "renameNoReplacePath").mockImplementation((source, destination) => {
			const result = realRename(source, destination);
			if (result.ok && String(destination).endsWith(".jsonl")) publishedTarget = String(destination);
			return result;
		});
		let replacementBytes: Buffer | undefined;
		SessionManagerTestHooks.afterForkTranscriptPublished = () => {
			if (!publishedTarget) throw new Error("Expected fork publication");
			replacementBytes = replaceFileWithSameBytes(publishedTarget);
			throw hookFailure;
		};
		try {
			let error: unknown;
			try {
				await session.fork();
			} catch (caught) {
				error = caught;
			}
			expect(publishedTarget).toBeDefined();
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("Failed to clean up fork publication");
			expect((error as Error).message).toContain("fork_transcript_identity_unavailable");
			expect((error as Error).cause).toBe(hookFailure);
			expect(fs.existsSync(publishedTarget!)).toBe(true);
			expect(fs.readFileSync(publishedTarget!, "utf8")).toBe(replacementBytes!.toString("utf8"));
			expect(session.getSessionFile()).toBe(sourceFile);
		} finally {
			SessionManagerTestHooks.afterForkTranscriptPublished = undefined;
			renameSpy.mockRestore();
			await session.close();
		}
	});

	for (const replacement of [false, true]) {
		it(`forkFromCaptured new directory ${replacement ? "preserves a same-byte replacement" : "removes the transcript"} after final source revalidation fails`, async () => {
			using tempDir = TempDir.createSync(`@gjc-fork-newdir-${replacement ? "replaced" : "removed"}-`);
			const root = fs.realpathSync(tempDir.path());
			const destinationDir = path.join(root, "new-fork-dir");
			const { session, sourceFile } = await createSourceSession(root, root);
			await session.close();
			const captured = SessionManager.captureTranscriptStrict(sourceFile);
			if (captured.kind !== "captured") throw new Error(`Expected captured transcript: ${captured.reason}`);
			let revalidateCalls = 0;
			let publishedTarget: string | undefined;
			let replacementBytes: Buffer | undefined;
			const snapshot: TranscriptSnapshotHandle = new Proxy(captured.snapshot, {
				get(target, property) {
					if (property === "revalidate") {
						return () => {
							revalidateCalls += 1;
							if (revalidateCalls === 4) {
								const names = transcriptJsonlNames(destinationDir);
								if (names.length !== 1) throw new Error("Expected published fork transcript");
								publishedTarget = path.join(destinationDir, names[0]!);
								if (replacement) replacementBytes = replaceFileWithSameBytes(publishedTarget);
								return { kind: "error", reason: "identity-mismatch" };
							}
							return target.revalidate();
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			try {
				if (replacement) {
					let error: unknown;
					try {
						await SessionManager.forkFromCaptured(snapshot, root, destinationDir);
					} catch (caught) {
						error = caught;
					}
					expect(error).toBeInstanceOf(Error);
					expect((error as Error).message).toContain("Failed to clean up fork destination");
					if (!publishedTarget) throw new Error("Expected published fork transcript");
					expect(fs.existsSync(publishedTarget)).toBe(true);
					expect(fs.readFileSync(publishedTarget, "utf8")).toBe(replacementBytes!.toString("utf8"));
				} else {
					const result = await SessionManager.forkFromCaptured(snapshot, root, destinationDir);
					expect(result).toEqual({ kind: "error", reason: "identity-mismatch" });
					expect(transcriptJsonlNames(destinationDir)).toEqual([]);
				}
				expect(fs.existsSync(sourceFile)).toBe(true);
			} finally {
				captured.snapshot.close();
			}
		});
	}

	for (const replacement of [false, true]) {
		it(`forkFromCaptured new directory with an identity-less adapter ${replacement ? "preserves a same-byte replacement" : "removes the transcript"} after final source revalidation fails`, async () => {
			using tempDir = TempDir.createSync(`@gjc-fork-newdir-adapter-${replacement ? "replaced" : "removed"}-`);
			const root = fs.realpathSync(tempDir.path());
			const destinationDir = path.join(root, "new-fork-dir");
			const storage = new IdentityLessExactCleanupStorage();
			const { session, sourceFile } = await createSourceSession(root, root, { storage });
			await session.close();
			const captured = SessionManager.captureTranscriptStrict(sourceFile, storage);
			if (captured.kind !== "captured") throw new Error(`Expected captured transcript: ${captured.reason}`);
			let revalidateCalls = 0;
			let publishedTarget: string | undefined;
			let replacementBytes: Buffer | undefined;
			const snapshot: TranscriptSnapshotHandle = new Proxy(captured.snapshot, {
				get(target, property) {
					if (property === "revalidate") {
						return () => {
							revalidateCalls += 1;
							if (revalidateCalls === 4) {
								const names = transcriptJsonlNames(destinationDir);
								if (names.length !== 1) throw new Error("Expected published fork transcript");
								publishedTarget = path.join(destinationDir, names[0]!);
								if (replacement) replacementBytes = replaceFileWithSameBytes(publishedTarget);
								return { kind: "error", reason: "identity-mismatch" };
							}
							return target.revalidate();
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			try {
				if (replacement) {
					let error: unknown;
					try {
						await SessionManager.forkFromCaptured(snapshot, root, destinationDir);
					} catch (caught) {
						error = caught;
					}
					expect(error).toBeInstanceOf(Error);
					expect((error as Error).message).toContain("Failed to clean up fork destination");
					if (!publishedTarget) throw new Error("Expected published fork transcript");
					expect(fs.existsSync(publishedTarget)).toBe(true);
					expect(fs.readFileSync(publishedTarget, "utf8")).toBe(replacementBytes!.toString("utf8"));
				} else {
					const result = await SessionManager.forkFromCaptured(snapshot, root, destinationDir);
					expect(result).toEqual({ kind: "error", reason: "identity-mismatch" });
					expect(transcriptJsonlNames(destinationDir)).toEqual([]);
				}
				expect(fs.existsSync(sourceFile)).toBe(true);
			} finally {
				captured.snapshot.close();
			}
		});
	}

	// Windows directory sync returns before opening the parent directory, so the fs.promises.open fault injection cannot run there.
	it.skipIf(process.platform === "win32")(
		"keeps the published transcript when the fork destination parent directory sync fails",
		async () => {
			using tempDir = TempDir.createSync("@gjc-fork-newdir-parent-sync-");
			const root = fs.realpathSync(tempDir.path());
			const destinationDir = path.join(root, "new-fork-dir");
			const { session, sourceFile } = await createSourceSession(root, root);
			await session.close();
			const captured = SessionManager.captureTranscriptStrict(sourceFile);
			if (captured.kind !== "captured") throw new Error(`Expected captured transcript: ${captured.reason}`);
			const realOpen = fs.promises.open;
			const syncFailure = new Error("parent_directory_sync_failed");
			let durabilityAttempted = false;
			fs.promises.open = (async (...args: Parameters<typeof fs.promises.open>) => {
				if (String(args[0]) === path.dirname(destinationDir) && args[1] === "r") {
					durabilityAttempted = true;
					throw syncFailure;
				}
				return await realOpen(...args);
			}) as typeof fs.promises.open;
			try {
				let error: unknown;
				try {
					await SessionManager.forkFromCaptured(captured.snapshot, root, destinationDir);
				} catch (caught) {
					error = caught;
				}
				expect(error).toBe(syncFailure);
				expect(durabilityAttempted).toBe(true);
				const published = transcriptJsonlNames(destinationDir);
				expect(published).toHaveLength(1);
				expect(fs.readFileSync(path.join(destinationDir, published[0]!), "utf8")).toContain("hello");
				expect(fs.existsSync(sourceFile)).toBe(true);
			} finally {
				fs.promises.open = realOpen;
				captured.snapshot.close();
			}
		},
	);
});
