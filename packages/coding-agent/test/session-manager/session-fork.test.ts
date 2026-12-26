import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { TempDir } from "@gajae-code/utils";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage, type SessionStorage } from "../../src/session/session-storage";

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
				const readFd = realOpenSync(target, fs.constants.O_RDONLY);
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
				const writeFd = realOpenSync(
					replacement,
					fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
					0o600,
				);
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
				replacedTarget = target;
				replacedBytes = bytes;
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

async function createCompactedSourceFile(
	root: string,
	destination: string | ReturnType<typeof SessionManager.managedDestination>,
): Promise<string> {
	const source = SessionManager.create(root, destination);
	const keptId = source.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	source.appendCompaction("compacted", "short", keptId, 1000);
	await source.ensureOnDisk();
	await source.flush();
	const sourceFile = source.getSessionFile();
	if (!sourceFile) throw new Error("Expected source session file");
	await source.close();
	return sourceFile;
}

function transcriptJsonlNames(dir: string): string[] {
	return fs
		.readdirSync(dir)
		.filter(entry => entry.endsWith(".jsonl"))
		.sort();
}

describe("SessionManager fork transcript post-publication failures", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	for (const kind of ["explicit", "managed"] as const) {
		it(`removes the confirmed fork transcript when destination read-back fails (${kind})`, async () => {
			using tempDir = TempDir.createSync(`@gjc-fork-readback-${kind}-`);
			const destination =
				kind === "managed" ? SessionManager.managedDestination(tempDir.path(), tempDir.path()) : tempDir.path();
			const session = SessionManager.create(tempDir.path(), destination);
			session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			await session.ensureOnDisk();
			await session.flush();
			const oldSessionFile = session.getSessionFile();
			if (!oldSessionFile) throw new Error("Expected session file");
			const injection = injectPostPublicationReadbackFailure();
			try {
				await expect(session.fork()).rejects.toThrow(injection.failure.message);
				expect(injection.hit()).toBe(true);
				expect(session.getSessionFile()).toBe(oldSessionFile);
				const entries = fs.readdirSync(path.dirname(oldSessionFile)).filter(entry => entry.endsWith(".jsonl"));
				expect(entries).toEqual([path.basename(oldSessionFile)]);
			} finally {
				injection.renameSpy.mockRestore();
				injection.openSpy.mockRestore();
				await session.close();
			}
		});

		it(`never deletes a replacement file when destination read-back fails (${kind})`, async () => {
			using tempDir = TempDir.createSync(`@gjc-fork-replaced-${kind}-`);
			const destination =
				kind === "managed" ? SessionManager.managedDestination(tempDir.path(), tempDir.path()) : tempDir.path();
			const session = SessionManager.create(tempDir.path(), destination);
			session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			await session.ensureOnDisk();
			await session.flush();
			const oldSessionFile = session.getSessionFile();
			if (!oldSessionFile) throw new Error("Expected session file");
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
				expect(session.getSessionFile()).toBe(oldSessionFile);
			} finally {
				injection.renameSpy.mockRestore();
				injection.openSpy.mockRestore();
				await session.close();
			}
		});
	}

	for (const kind of ["explicit", "managed"] as const) {
		it(`forkFromCaptured removes the confirmed transcript when destination read-back fails (${kind})`, async () => {
			using tempDir = TempDir.createSync(`@gjc-fork-captured-readback-${kind}-`);
			const destination =
				kind === "managed" ? SessionManager.managedDestination(tempDir.path(), tempDir.path()) : tempDir.path();
			const source = SessionManager.create(tempDir.path(), destination);
			source.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			await source.ensureOnDisk();
			await source.flush();
			const sourceFile = source.getSessionFile();
			if (!sourceFile) throw new Error("Expected source session file");
			await source.close();
			const captured = SessionManager.captureTranscriptStrict(sourceFile);
			if (captured.kind !== "captured") throw new Error(`Expected captured transcript: ${captured.reason}`);
			const injection = injectPostPublicationReadbackFailure();
			try {
				await expect(
					SessionManager.forkFromCaptured(captured.snapshot, tempDir.path(), destination),
				).rejects.toThrow(injection.failure.message);
				expect(injection.hit()).toBe(true);
				const entries = fs.readdirSync(path.dirname(sourceFile)).filter(entry => entry.endsWith(".jsonl"));
				expect(entries).toEqual([path.basename(sourceFile)]);
			} finally {
				captured.snapshot.close();
				injection.renameSpy.mockRestore();
				injection.openSpy.mockRestore();
			}
		});

		it(`forkFromCaptured never deletes a replacement file when destination read-back fails (${kind})`, async () => {
			using tempDir = TempDir.createSync(`@gjc-fork-captured-replaced-${kind}-`);
			const destination =
				kind === "managed" ? SessionManager.managedDestination(tempDir.path(), tempDir.path()) : tempDir.path();
			const source = SessionManager.create(tempDir.path(), destination);
			source.appendMessage({ role: "user", content: "hello", timestamp: 1 });
			await source.ensureOnDisk();
			await source.flush();
			const sourceFile = source.getSessionFile();
			if (!sourceFile) throw new Error("Expected source session file");
			await source.close();
			const captured = SessionManager.captureTranscriptStrict(sourceFile);
			if (captured.kind !== "captured") throw new Error(`Expected captured transcript: ${captured.reason}`);
			const injection = injectPostPublicationReadbackFailure({ replaceWithSameBytes: true });
			try {
				let error: unknown;
				try {
					await SessionManager.forkFromCaptured(captured.snapshot, tempDir.path(), destination);
				} catch (caught) {
					error = caught;
				}
				expect(injection.hit()).toBe(true);
				expect(error).toBeInstanceOf(Error);
				expect((error as Error).message).toContain("Failed to clean up fork destination");
				expect((error as Error).cause).toBe(injection.failure);
				const target = injection.replacedTarget();
				if (!target) throw new Error("Expected replaced fork transcript");
				expect(fs.existsSync(target)).toBe(true);
				expect(fs.readFileSync(target, "utf8")).toBe(injection.replacedBytes()!.toString("utf8"));
				expect(fs.existsSync(sourceFile)).toBe(true);
			} finally {
				captured.snapshot.close();
				injection.renameSpy.mockRestore();
				injection.openSpy.mockRestore();
			}
		});
	}

	it("preserves a same-byte replacement when an explicit SessionStorage adapter delegates to a File writer", async () => {
		using tempDir = TempDir.createSync("@gjc-fork-adapter-replaced-");
		const root = fs.realpathSync(tempDir.path());
		const fileStorage = new FileSessionStorage();
		const adapter = new Proxy(fileStorage, {
			getPrototypeOf: () => null,
			get(target, property) {
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as SessionStorage;
		const session = SessionManager.create(root, root, adapter);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await session.ensureOnDisk();
		await session.flush();
		const oldSessionFile = session.getSessionFile();
		if (!oldSessionFile) throw new Error("Expected session file");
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
			expect(session.getSessionFile()).toBe(oldSessionFile);
		} finally {
			injection.renameSpy.mockRestore();
			injection.openSpy.mockRestore();
			await session.close();
		}
	});

	for (const operation of ["forkFrom", "forkFromCaptured"] as const) {
		for (const kind of ["explicit", "managed"] as const) {
			it(`${operation} bounded removes the confirmed transcript when destination read-back fails (${kind})`, async () => {
				using tempDir = TempDir.createSync(`@gjc-${operation}-bounded-readback-${kind}-`);
				const destination =
					kind === "managed" ? SessionManager.managedDestination(tempDir.path(), tempDir.path()) : tempDir.path();
				const sourceFile = await createCompactedSourceFile(tempDir.path(), destination);
				const captured =
					operation === "forkFromCaptured" ? SessionManager.captureTranscriptStrict(sourceFile) : undefined;
				if (captured && captured.kind !== "captured")
					throw new Error(`Expected captured transcript: ${captured.reason}`);
				const injection = injectPostPublicationReadbackFailure();
				try {
					const forkPromise =
						operation === "forkFrom"
							? SessionManager.forkFrom(
									sourceFile,
									tempDir.path(),
									destination,
									new FileSessionStorage(),
									"copy-retain",
									"enabled",
								)
							: SessionManager.forkFromCaptured(
									captured!.snapshot,
									tempDir.path(),
									destination,
									"copy-retain",
									"enabled",
								);
					await expect(forkPromise).rejects.toThrow(injection.failure.message);
					expect(injection.hit()).toBe(true);
					expect(transcriptJsonlNames(path.dirname(sourceFile))).toEqual([path.basename(sourceFile)]);
				} finally {
					captured?.snapshot.close();
					injection.renameSpy.mockRestore();
					injection.openSpy.mockRestore();
				}
			});

			it(`${operation} bounded never deletes a replacement file when destination read-back fails (${kind})`, async () => {
				using tempDir = TempDir.createSync(`@gjc-${operation}-bounded-replaced-${kind}-`);
				const destination =
					kind === "managed" ? SessionManager.managedDestination(tempDir.path(), tempDir.path()) : tempDir.path();
				const sourceFile = await createCompactedSourceFile(tempDir.path(), destination);
				const captured =
					operation === "forkFromCaptured" ? SessionManager.captureTranscriptStrict(sourceFile) : undefined;
				if (captured && captured.kind !== "captured")
					throw new Error(`Expected captured transcript: ${captured.reason}`);
				const injection = injectPostPublicationReadbackFailure({ replaceWithSameBytes: true });
				try {
					let error: unknown;
					try {
						if (operation === "forkFrom") {
							await SessionManager.forkFrom(
								sourceFile,
								tempDir.path(),
								destination,
								new FileSessionStorage(),
								"copy-retain",
								"enabled",
							);
						} else {
							await SessionManager.forkFromCaptured(
								captured!.snapshot,
								tempDir.path(),
								destination,
								"copy-retain",
								"enabled",
							);
						}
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
					expect(fs.existsSync(sourceFile)).toBe(true);
				} finally {
					captured?.snapshot.close();
					injection.renameSpy.mockRestore();
					injection.openSpy.mockRestore();
				}
			});
		}
	}
});
