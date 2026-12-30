import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { canonicalDeviceId, MANAGED_ARTIFACT_MAX_FILE_BYTES } from "../src/sdk/session-readonly/inspection";
import { ArtifactManager } from "../src/session/artifacts";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const stores: ManagedSessionDescendantStore[] = [];
const directories: string[] = [];

interface ArtifactFixture {
	manager: ArtifactManager;
	store: ManagedSessionDescendantStore;
	root: string;
	artifactsDir: string;
	artifactPath: string;
	id: string;
}

async function fixture(content: string, pathBacked = false): Promise<ArtifactFixture> {
	const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-artifact-read-identity-"));
	directories.push(root);
	await fsp.chmod(root, 0o700);
	const artifactsDir = path.join(root, "artifacts");
	let store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifactsDir);
	stores.push(store);
	let manager = new ArtifactManager(store);
	const id = await manager.save(content, "tool");
	if (pathBacked) {
		store = new ManagedSessionDescendantStore(
			managedDirectoryRoot(root),
			artifactsDir,
			undefined,
			"default",
			root,
			managedDirectoryRoot(artifactsDir),
			"read-only",
		);
		stores.push(store);
		manager = new ArtifactManager(store);
	}
	return { manager, store, root, artifactsDir, artifactPath: path.join(artifactsDir, `${id}.tool.log`), id };
}

function forwardingNativeFileSpies() {
	const openFile = native.RecoveryFsRoot.prototype.openFile;
	const readChunk = native.RecoveryFsFile.prototype.readChunk;
	const close = native.RecoveryFsFile.prototype.close;
	const openFileSpy = vi.spyOn(native.RecoveryFsRoot.prototype, "openFile").mockImplementation(function (
		this: native.RecoveryFsRoot,
		relativePath: string,
	) {
		return openFile.call(this, relativePath);
	});
	const readChunkSpy = vi.spyOn(native.RecoveryFsFile.prototype, "readChunk").mockImplementation(function (
		this: native.RecoveryFsFile,
		offset: number,
		maxBytes: number,
	) {
		return readChunk.call(this, offset, maxBytes);
	});
	const closeSpy = vi.spyOn(native.RecoveryFsFile.prototype, "close").mockImplementation(function (
		this: native.RecoveryFsFile,
	) {
		return close.call(this);
	});
	return { openFileSpy, readChunkSpy, closeSpy };
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const result = await reader.read();
		if (result.done) break;
		chunks.push(result.value);
		size += result.value.byteLength;
	}
	const output = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		output.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return output;
}

afterEach(async () => {
	for (const store of stores.splice(0)) store.close();
	vi.restoreAllMocks();
	await Promise.all(directories.splice(0).map(directory => fsp.rm(directory, { recursive: true, force: true })));
});

describe.skipIf(process.platform !== "linux")("managed artifact reads stay bound to captured file identity", () => {
	for (const target of ["root", "file"]) {
		it(`refuses ${target} mode drift without repairing permissions`, async () => {
			const { manager, id, artifactPath, artifactsDir } = await fixture("private output");
			const pathname = target === "root" ? artifactsDir : artifactPath;
			const mode = target === "root" ? 0o750 : 0o640;
			await fsp.chmod(pathname, mode);

			await expect(manager.getPath(id)).rejects.toThrow("mode_mismatch");
			await expect(manager.readRange(id)).rejects.toThrow("mode_mismatch");
			await expect(manager.openReadStream(id)).rejects.toThrow("mode_mismatch");
			expect((await fsp.stat(pathname)).mode & 0o777).toBe(mode);
		});
	}

	it("preserves Blob text decoding for BOM, split UTF-8, and numeric byte ranges", async () => {
		const { manager, id, artifactPath } = await fixture("﻿hé𐐀tail");
		const file = Bun.file(artifactPath);
		for (const range of [
			{ start: 0, endExclusive: 14 },
			{ start: 0, endExclusive: 3 },
			{ start: 4, endExclusive: 5 },
			{ start: 5, endExclusive: 8 },
			{ start: 0.8, endExclusive: 10.9 },
			{ start: -4, endExclusive: 100 },
			{ start: Number.POSITIVE_INFINITY, endExclusive: Number.POSITIVE_INFINITY },
			{ start: Number.NaN, endExclusive: 8 },
			{ start: 4, endExclusive: Number.NaN },
		]) {
			const start = Math.max(0, Math.min(file.size, range.start));
			const end = Math.max(start, Math.min(file.size, range.endExclusive));
			expect(await manager.readRange(id, range)).toBe(await file.slice(start, end).text());
		}
	});

	it("reads exact bounded ranges and streams through the retained native read object", async () => {
		const text = `${"first-chunk-".repeat(7000)}${"second-chunk-".repeat(7000)}`;
		const { manager, id } = await fixture(text);
		const spies = forwardingNativeFileSpies();

		expect(await manager.readRange(id, { start: 7, endExclusive: 29 })).toBe(text.slice(7, 29));
		const streamed = await readStream(
			await manager.openReadStream(id, { start: 13, endExclusive: text.length - 11 }),
		);
		expect(new TextDecoder().decode(streamed)).toBe(text.slice(13, -11));
		expect(spies.openFileSpy).toHaveBeenCalledTimes(1);
		expect(spies.readChunkSpy.mock.calls.length).toBeGreaterThan(1);
		expect(spies.closeSpy).toHaveBeenCalledTimes(1);
	});

	it("rejects a leaf replaced with an outside symlink after native identity capture", async () => {
		const { manager, id, artifactPath, root } = await fixture("trusted bytes");
		const outside = path.join(root, "outside.txt");
		const displaced = path.join(root, "displaced.txt");
		await fsp.writeFile(outside, "outside secret");
		const stat = native.RecoveryFsRoot.prototype.stat;
		let replaced = false;
		vi.spyOn(native.RecoveryFsRoot.prototype, "stat").mockImplementation(function (
			this: native.RecoveryFsRoot,
			relativePath: string,
		) {
			const result = stat.call(this, relativePath);
			if (!replaced && relativePath === `${id}.tool.log`) {
				replaced = true;
				fs.renameSync(artifactPath, displaced);
				fs.symlinkSync(outside, artifactPath);
			}
			return result;
		});

		await expect(manager.readRange(id)).rejects.toThrow();
		expect(replaced).toBe(true);
		expect(await fsp.readFile(outside, "utf8")).toBe("outside secret");
	});

	it("rejects a same-name new inode rather than returning its bytes", async () => {
		const { manager, id, artifactPath, root } = await fixture("original bytes");
		const replacement = path.join(root, "replacement.txt");
		const displaced = path.join(root, "original.txt");
		await fsp.writeFile(replacement, "replacement bytes", { mode: 0o600 });
		const stat = native.RecoveryFsRoot.prototype.stat;
		let replaced = false;
		vi.spyOn(native.RecoveryFsRoot.prototype, "stat").mockImplementation(function (
			this: native.RecoveryFsRoot,
			relativePath: string,
		) {
			const result = stat.call(this, relativePath);
			if (!replaced && relativePath === `${id}.tool.log`) {
				replaced = true;
				fs.renameSync(artifactPath, displaced);
				fs.renameSync(replacement, artifactPath);
			}
			return result;
		});

		await expect(manager.readRange(id)).rejects.toThrow("source_changed");
		expect(replaced).toBe(true);
	});

	it("rejects in-place mutation between stream chunks and closes the actual native handle", async () => {
		const text = "a".repeat(ARTIFACT_TEST_STREAM_BYTES);
		const { manager, id, artifactPath } = await fixture(text);
		const spies = forwardingNativeFileSpies();
		const reader = (await manager.openReadStream(id)).getReader();
		const first = await reader.read();
		expect(first.value?.byteLength).toBe(64 * 1024);
		fs.appendFileSync(artifactPath, "changed after the first chunk");

		await expect(reader.read()).rejects.toThrow("source_changed");
		expect(spies.readChunkSpy.mock.calls.length).toBe(1);
		expect(spies.closeSpy).toHaveBeenCalledTimes(1);
	});

	it("does not switch to a same-name replacement between stream chunks", async () => {
		const { manager, id, artifactPath, root } = await fixture("a".repeat(ARTIFACT_TEST_STREAM_BYTES));
		const replacement = path.join(root, "replacement.log");
		const displaced = path.join(root, "original.log");
		const spies = forwardingNativeFileSpies();
		const reader = (await manager.openReadStream(id)).getReader();
		const first = await reader.read();
		expect(first.value?.byteLength).toBe(64 * 1024);
		await fsp.writeFile(replacement, "B".repeat(ARTIFACT_TEST_STREAM_BYTES));
		await fsp.rename(artifactPath, displaced);
		await fsp.rename(replacement, artifactPath);

		await expect(reader.read()).rejects.toThrow("source_changed");
		expect(spies.readChunkSpy.mock.calls.length).toBe(1);
		expect(spies.closeSpy).toHaveBeenCalledTimes(1);
		expect(await fsp.readFile(artifactPath, "utf8")).toBe("B".repeat(ARTIFACT_TEST_STREAM_BYTES));
	});

	it("closes the retained native handle when a consumer cancels", async () => {
		const { manager, id } = await fixture("x".repeat(ARTIFACT_TEST_STREAM_BYTES));
		const spies = forwardingNativeFileSpies();
		const reader = (await manager.openReadStream(id)).getReader();
		const first = await reader.read();
		expect(first.value?.byteLength).toBe(64 * 1024);
		await reader.cancel("consumer stopped");

		expect(spies.openFileSpy).toHaveBeenCalledTimes(1);
		expect(spies.readChunkSpy).toHaveBeenCalledTimes(1);
		expect(spies.closeSpy).toHaveBeenCalledTimes(1);
	});

	it("rejects a replaced managed root between stream chunks and still releases the file handle", async () => {
		const { manager, id, artifactsDir, root } = await fixture("r".repeat(ARTIFACT_TEST_STREAM_BYTES));
		const moved = path.join(root, "moved-artifacts");
		const spies = forwardingNativeFileSpies();
		const reader = (await manager.openReadStream(id)).getReader();
		const first = await reader.read();
		expect(first.value?.byteLength).toBe(64 * 1024);
		await fsp.rename(artifactsDir, moved);
		await fsp.mkdir(artifactsDir, { mode: 0o700 });
		await fsp.writeFile(path.join(artifactsDir, `${id}.tool.log`), "untrusted replacement");

		await expect(reader.read()).rejects.toThrow("Managed descendant root binding changed");
		expect(spies.closeSpy).toHaveBeenCalledTimes(1);
	});

	it("path-backed range reads reject a symlink swapped in after the leaf descriptor opens", async () => {
		const { manager, id, artifactPath, root } = await fixture("path-backed trusted", true);
		const outside = path.join(root, "outside.txt");
		const displaced = path.join(root, "displaced.txt");
		await fsp.writeFile(outside, "path-backed outside secret");
		expect(await manager.readRange(id, { start: 2, endExclusive: 10 })).toBe("th-backe");
		const openSync = fs.openSync.bind(fs);
		let replaced = false;
		vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
			const fd = openSync(file, flags as never, mode as never);
			const pathname = typeof file === "string" ? file : file.toString();
			if (!replaced && path.resolve(pathname) === path.resolve(artifactPath)) {
				replaced = true;
				fs.renameSync(artifactPath, displaced);
				fs.symlinkSync(outside, artifactPath);
			}
			return fd;
		}) as typeof fs.openSync);

		// Which source-binding refusal fires first depends on whether this read
		// captures the expected descriptor before or after the swap: a leaf that is
		// re-checked by name reports `source_changed`, and a descriptor bound against
		// the previously retained identity reports
		// `managed_range_generation_mismatch`. Both refuse, and the outside file must
		// never be read either way, so assert the refusal set rather than the winner.
		await expect(manager.readRange(id)).rejects.toThrow(/^(?:source_changed|managed_range_generation_mismatch)$/u);
		expect(replaced).toBe(true);
		expect(await fsp.readFile(outside, "utf8")).toBe("path-backed outside secret");
	});

	it("path-backed streams pin the captured metadata across chunks and close every opened descriptor", async () => {
		const { manager, id, artifactPath } = await fixture("p".repeat(ARTIFACT_TEST_STREAM_BYTES), true);
		const openSync = fs.openSync.bind(fs);
		const closeSync = fs.closeSync.bind(fs);
		const readDescriptors = new Set<number>();
		let openedReadDescriptors = 0;
		let closedReadDescriptors = 0;
		vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
			const fd = openSync(file, flags as never, mode as never);
			const pathname = typeof file === "string" ? file : file.toString();
			if (
				path.resolve(pathname) === path.resolve(artifactPath) &&
				typeof flags === "number" &&
				(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0
			) {
				openedReadDescriptors++;
				readDescriptors.add(fd);
			}
			return fd;
		}) as typeof fs.openSync);
		vi.spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
			if (readDescriptors.delete(fd)) closedReadDescriptors++;
			return closeSync(fd);
		}) as typeof fs.closeSync);
		const reader = (await manager.openReadStream(id)).getReader();
		const first = await reader.read();
		expect(first.value?.byteLength).toBe(64 * 1024);
		fs.appendFileSync(artifactPath, "changed after the first chunk");

		await expect(reader.read()).rejects.toThrow("managed_range_generation_mismatch");
		expect(openedReadDescriptors).toBeGreaterThan(0);
		expect(closedReadDescriptors).toBe(openedReadDescriptors);
		expect(readDescriptors.size).toBe(0);
	});
});

describe("managed artifact leaf access without full tree capture", () => {
	it("distinguishes an absent leaf from a lost root binding", async () => {
		const { store, artifactsDir, root } = await fixture("private output");
		expect(store.captureArtifactDescriptor("absent.log")).toBeNull();
		await fsp.rename(artifactsDir, path.join(root, "moved-artifacts"));
		expect(() => store.captureArtifactDescriptor("absent.log")).toThrow("ENOENT");
	});

	it("serves getPath, exists, readRange, and openReadStream when captureTree fails on an unrelated sibling", async () => {
		const content = "managed leaf content";
		const { manager, store, id, artifactPath, artifactsDir } = await fixture(content);
		await Bun.write(path.join(artifactsDir, "unrelated-sibling.log"), "unrelated sibling content");
		const captureTree = vi.spyOn(store, "captureTree").mockImplementation(() => {
			throw new Error("artifact_capacity_exceeded");
		});

		expect(await manager.getPath(id)).toBe(await fsp.realpath(artifactPath));
		expect(await manager.exists(id)).toBe(true);
		expect(await manager.readRange(id, { start: 8, endExclusive: 12 })).toBe("leaf");
		const streamed = await manager.openReadStream(id);
		expect(new TextDecoder().decode(await readStream(streamed))).toBe(content);
		expect(captureTree).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === "win32")("rejects a leaf replaced by an outside symlink", async () => {
		const { manager, id, artifactPath, root } = await fixture("trusted bytes");
		const outside = path.join(root, "outside.txt");
		const displaced = path.join(root, "displaced.txt");
		await Bun.write(outside, "outside secret");
		await fsp.rename(artifactPath, displaced);
		await fsp.symlink(outside, artifactPath);

		await expect(manager.getPath(id)).rejects.toThrow();
		await expect(manager.readRange(id)).rejects.toThrow();
		await expect(manager.openReadStream(id)).rejects.toThrow();
		expect(await fsp.readFile(outside, "utf8")).toBe("outside secret");
	});

	it("rejects a leaf replaced by an outside hard link", async () => {
		const { manager, id, artifactPath, root } = await fixture("trusted bytes");
		const outside = path.join(root, "outside.txt");
		const displaced = path.join(root, "displaced.txt");
		await Bun.write(outside, "outside secret");
		await fsp.rename(artifactPath, displaced);
		await fsp.link(outside, artifactPath);

		const refusal = process.platform === "linux" ? "hard_link" : "source_changed";
		await expect(manager.getPath(id)).rejects.toThrow(refusal);
		await expect(manager.readRange(id)).rejects.toThrow(refusal);
		await expect(manager.openReadStream(id)).rejects.toThrow(refusal);
		expect(await fsp.readFile(outside, "utf8")).toBe("outside secret");
	});

	it("rejects an artifact above the single-file cap before reading", async () => {
		const { manager, id, artifactPath } = await fixture("small content");
		await fsp.truncate(artifactPath, MANAGED_ARTIFACT_MAX_FILE_BYTES + 1);

		await expect(manager.getPath(id)).rejects.toThrow("artifact_capacity_exceeded");
		await expect(manager.readRange(id)).rejects.toThrow("artifact_capacity_exceeded");
		await expect(manager.openReadStream(id)).rejects.toThrow("artifact_capacity_exceeded");
	});
});

const ARTIFACT_TEST_STREAM_BYTES = 2 * 64 * 1024 + 17;

describe("path-backed staged artifact reads with Windows signed device ids", () => {
	it("accepts an unchanged staging root whose device id is sign-extended", async () => {
		const root = await fsp.mkdtemp(path.join(os.tmpdir(), "gjc-artifact-signed-device-"));
		directories.push(root);
		await fsp.chmod(root, 0o700);
		const stagingDir = path.join(root, "parent", ".staging", "signed-device");
		const stagingParent = path.dirname(stagingDir);
		const parent = new ArtifactManager(path.join(root, "parent"));
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		const lstatSync = fs.lstatSync.bind(fs);
		const canonicalWinDev = canonicalDeviceId(-1n, "win32");
		let windowsReadPlatform = false;
		const signed = (stat: fs.BigIntStats, dev: bigint) =>
			Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev }) as fs.BigIntStats;
		const canonicalIdentity = native.canonicalExistingDirectoryIdentity;
		const identitySpy = vi.spyOn(native, "canonicalExistingDirectoryIdentity").mockImplementation(pathname => {
			const result = canonicalIdentity(typeof pathname === "string" ? pathname : Buffer.from(pathname));
			return path.resolve(String(pathname)) === stagingDir && result.ok
				? { ...result, platform: "win32", dev: "-1" }
				: result;
		});
		const lstatSpy = vi.spyOn(fs, "lstatSync").mockImplementation(((
			target: fs.PathLike,
			options?: fs.StatSyncOptions,
		) => {
			const stat = lstatSync(target, options) as fs.BigIntStats | undefined;
			if (!stat || typeof stat.dev !== "bigint" || !stat.isDirectory()) return stat;
			const resolved = path.resolve(String(target));
			if (resolved !== stagingParent && !resolved.startsWith(`${stagingParent}${path.sep}`)) return stat;
			return signed(stat, windowsReadPlatform ? -1n : canonicalWinDev);
		}) as typeof fs.lstatSync);
		const snapshotDirectoryTree = native.snapshotDirectoryTree;
		const snapshotSpy = vi.spyOn(native, "snapshotDirectoryTree").mockImplementation(pathname => {
			const result = snapshotDirectoryTree(pathname);
			if (!result.ok || !result.snapshot) return result;
			const resolved = path.resolve(String(pathname));
			if (resolved !== stagingParent && !resolved.startsWith(`${stagingParent}${path.sep}`)) return result;
			const dev = canonicalWinDev.toString();
			return {
				...result,
				snapshot: {
					...result.snapshot,
					rootDev: dev,
					entries: result.snapshot.entries.map(entry => (entry.kind === "directory" ? { ...entry, dev } : entry)),
				},
			};
		});
		try {
			const staging = await parent.createAttemptStaging("signed-device");
			const id = await staging.save("signed-device payload", "tool");
			expect(path.resolve(staging.dir)).toBe(path.resolve(stagingDir));
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			windowsReadPlatform = true;
			const verifyPath = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurity")
				.mockReturnValue({ ok: true } as unknown as native.NativeOwnerOnlySecurityResult);
			const verifyExpected = vi
				.spyOn(native, "verifyOwnerOnlyPathSecurityExpected")
				.mockReturnValue({ ok: true } as unknown as native.NativeOwnerOnlySecurityResult);
			try {
				expect(await staging.readRange(id)).toBe("signed-device payload");
				const stream = await staging.openReadStream(id);
				expect(new TextDecoder().decode(await readStream(stream))).toBe("signed-device payload");
			} finally {
				verifyExpected.mockRestore();
				verifyPath.mockRestore();
			}
		} finally {
			snapshotSpy.mockRestore();
			lstatSpy.mockRestore();
			identitySpy.mockRestore();
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	});
});
