import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { InternalUrlRouter } from "@gajae-code/coding-agent/internal-urls";
import { ArtifactManager } from "@gajae-code/coding-agent/session/artifacts";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { ReadTool } from "@gajae-code/coding-agent/tools/read";
import {
	canonicalDeviceId,
	canonicalFileId,
	MANAGED_ARTIFACT_MAX_FILE_BYTES,
} from "../src/sdk/session-readonly/inspection";
import { ManagedSessionScopeTestHooks } from "../src/sdk/session-readonly/scope";
import { bindArtifactRoot } from "../src/session/internal/artifact-reader";
import { assertManagedDirectoryRoot } from "../src/session/internal/managed-session-storage";

function toolSessionFor(sessionManager: SessionManager, cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		hasEditTool: false,
		getSessionFile: () => sessionManager.getSessionFile() ?? null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => sessionManager.getArtifactsDir(),
		getArtifactManager: () => sessionManager.getArtifactManager(),
		getSnapshotArtifactsDir: () => sessionManager.getSnapshotArtifactsDir(),
		isArtifactManagerAuthorized: (manager: ArtifactManager) => sessionManager.isArtifactManagerAuthorized(manager),
		getAuthorizedArtifactsDirs: () => {
			const manager = sessionManager.getArtifactManager();
			return manager ? [manager.dir] : [];
		},
		settings: Settings.isolated(),
	} as unknown as ToolSession;
}

function toolContext(): AgentToolContext {
	return {
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		toolNames: ["read"],
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	} as unknown as AgentToolContext;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(block => block.type === "text")
		.map(block => block.text ?? "")
		.join("\n");
}

async function readInternalUrl(session: ToolSession, url: string) {
	const tool = new ReadTool(session);
	return tool.execute("read-plain-artifact-authority", { path: url }, undefined, undefined, toolContext());
}

function ensurePlainRoot(root: string): string {
	fs.mkdirSync(root, { recursive: true });
	fs.chmodSync(root, 0o755);
	return root;
}

function createPlainRoot(name = "artifacts"): string {
	return ensurePlainRoot(path.join(tempDir, name));
}

function writePlainArtifact(root: string, id: string, suffix: string, content: string): string {
	const file = path.join(root, `${id}.${suffix}`);
	fs.writeFileSync(file, content, { mode: 0o644 });
	fs.chmodSync(file, 0o644);
	return file;
}

const ARTIFACT_TEST_STREAM_BYTES = 2 * 64 * 1024 + 17;
let tempDir: string;

beforeEach(() => {
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "plain-artifact-authority-"));
	InternalUrlRouter.resetForTests();
});

afterEach(() => {
	ManagedSessionScopeTestHooks.platform = undefined;
	ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
	vi.restoreAllMocks();
	InternalUrlRouter.resetForTests();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("plain artifact read identity", () => {
	it("reads a short range and stream from a large sparse artifact", async () => {
		const root = createPlainRoot();
		const file = writePlainArtifact(root, "1", "note.log", "hello");
		fs.truncateSync(file, 129 * 1024 * 1024);
		const manager = new ArtifactManager(root);
		expect(await manager.exists("1")).toBe(true);
		expect(await manager.readRange("1", { start: 1, endExclusive: 2 })).toBe("e");
		const stream = await manager.openReadStream("1", { start: 2, endExclusive: 5 });
		expect(await new Response(stream).text()).toBe("llo");
	});

	it.skipIf(process.platform === "win32")("rejects plain artifact symlink and hard-link leaves", async () => {
		const root = createPlainRoot();
		const outside = path.join(tempDir, "outside-secret");
		fs.writeFileSync(outside, "outside secret");

		const symlinkPath = writePlainArtifact(root, "0", "note.log", "trusted bytes");
		fs.unlinkSync(symlinkPath);
		fs.symlinkSync(outside, symlinkPath);

		const hardlinkPath = writePlainArtifact(root, "1", "note.log", "trusted bytes");
		fs.unlinkSync(hardlinkPath);
		fs.linkSync(outside, hardlinkPath);

		const manager = new ArtifactManager(root);
		await expect(manager.readRange("0")).rejects.toThrow();
		await expect(manager.openReadStream("0")).rejects.toThrow();
		await expect(manager.readRange("1")).rejects.toThrow("source_changed");
		await expect(manager.openReadStream("1")).rejects.toThrow("source_changed");
		expect(fs.readFileSync(outside, "utf8")).toBe("outside secret");
	});

	it.skipIf(process.platform === "win32")("rejects a symlinked plain artifact root", async () => {
		const realRoot = createPlainRoot("real-root");
		writePlainArtifact(realRoot, "0", "note.log", "trusted bytes");
		const linkRoot = path.join(tempDir, "artifact-root-link");
		fs.symlinkSync(realRoot, linkRoot);

		const manager = new ArtifactManager(linkRoot);
		await expect(manager.readRange("0")).rejects.toThrow("unsafe_artifacts");
		await expect(manager.openReadStream("0")).rejects.toThrow("unsafe_artifacts");
	});

	for (const replacement of ["symlink", "directory"] as const) {
		it.skipIf(replacement === "symlink" && process.platform === "win32")(
			`rejects a plain root replaced by a ${replacement} between stream chunks`,
			async () => {
				const text = "r".repeat(ARTIFACT_TEST_STREAM_BYTES);
				const root = createPlainRoot();
				writePlainArtifact(root, "0", "note.log", text);
				const manager = new ArtifactManager(root);

				const displacedRoot = path.join(tempDir, "displaced-root");
				const incomingRoot = createPlainRoot("incoming-root");
				writePlainArtifact(incomingRoot, "0", "note.log", text);

				const reader = (await manager.openReadStream("0")).getReader();
				const first = await reader.read();
				expect(first.value?.byteLength).toBe(64 * 1024);

				fs.renameSync(root, displacedRoot);
				if (replacement === "symlink") fs.symlinkSync(incomingRoot, root);
				else fs.renameSync(incomingRoot, root);

				await expect(reader.read()).rejects.toThrow("Managed root authority changed");
			},
		);
	}

	it("rejects same-byte plain leaf replacement between stream chunks and on cancel", async () => {
		const text = "s".repeat(ARTIFACT_TEST_STREAM_BYTES);
		const root = createPlainRoot();
		const artifactPath = writePlainArtifact(root, "0", "note.log", text);
		const manager = new ArtifactManager(root);

		const firstReader = (await manager.openReadStream("0")).getReader();
		const firstChunk = await firstReader.read();
		expect(firstChunk.value?.byteLength).toBe(64 * 1024);
		const replacement = path.join(tempDir, "same-bytes-replacement");
		fs.writeFileSync(replacement, text, { mode: 0o644 });
		fs.chmodSync(replacement, 0o644);
		fs.renameSync(artifactPath, path.join(tempDir, "same-bytes-displaced"));
		fs.renameSync(replacement, artifactPath);
		await expect(firstReader.read()).rejects.toThrow("source_changed");

		const cancelReader = (await manager.openReadStream("0")).getReader();
		const cancelChunk = await cancelReader.read();
		expect(cancelChunk.value?.byteLength).toBe(64 * 1024);
		const cancelReplacement = path.join(tempDir, "same-bytes-cancel-replacement");
		fs.writeFileSync(cancelReplacement, text, { mode: 0o644 });
		fs.chmodSync(cancelReplacement, 0o644);
		fs.renameSync(artifactPath, path.join(tempDir, "same-bytes-cancel-displaced"));
		fs.renameSync(cancelReplacement, artifactPath);
		await expect(cancelReader.cancel("consumer stopped")).rejects.toThrow("source_changed");
	});

	it("cancels a plain stream and releases its read descriptors", async () => {
		const text = "x".repeat(ARTIFACT_TEST_STREAM_BYTES);
		const root = createPlainRoot();
		const artifactPath = writePlainArtifact(root, "0", "note.log", text);
		const manager = new ArtifactManager(root);
		const openSync = fs.openSync.bind(fs);
		const closeSync = fs.closeSync.bind(fs);
		const openDescriptors = new Set<number>();
		spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
			const fd = openSync(file, flags as never, mode as never);
			if (typeof file === "string" && path.resolve(file) === path.resolve(artifactPath)) openDescriptors.add(fd);
			return fd;
		}) as typeof fs.openSync);
		spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
			openDescriptors.delete(fd);
			return closeSync(fd);
		}) as typeof fs.closeSync);

		const reader = (await manager.openReadStream("0")).getReader();
		const first = await reader.read();
		expect(first.value?.byteLength).toBe(64 * 1024);
		await reader.cancel("consumer stopped");
		expect(openDescriptors.size).toBe(0);
		expect((await reader.read()).done).toBe(true);
	});
});

describe("ReadTool plain artifact URL authority", () => {
	it("refuses a duplicate in a previously missing secondary root during resolution", async () => {
		const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
		try {
			const root = ensurePlainRoot(owner.getArtifactManager()!.dir);
			writePlainArtifact(root, "0", "note.log", "first");
			const missing = path.join(tempDir, "not-yet-created");
			const session = { ...toolSessionFor(owner, tempDir), getAuthorizedArtifactsDirs: () => [root, missing] };
			expect(textOf(await readInternalUrl(session, "artifact://0"))).toContain("first");
			const router = InternalUrlRouter.instance();
			const resolve = router.resolve.bind(router);
			spyOn(router, "resolve").mockImplementationOnce((...args) => {
				const pending = resolve(...args);
				writePlainArtifact(ensurePlainRoot(missing), "0", "other.log", "duplicate");
				return pending;
			});
			await expect(readInternalUrl(session, "artifact://0")).rejects.toThrow("artifact_root_changed");
		} finally {
			await owner.close();
		}
	});

	it("rechecks a bound root when opendir fails during a rename but preserves unrelated errors", async () => {
		const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
		try {
			const root = ensurePlainRoot(owner.getArtifactManager()!.dir);
			writePlainArtifact(root, "0", "note.log", "first");
			const session = toolSessionFor(owner, tempDir);
			const open = spyOn(fsp, "opendir");
			open.mockRejectedValueOnce(new Error("directory I/O failed"));
			await expect(readInternalUrl(session, "artifact://0")).rejects.toThrow("directory I/O failed");
			open.mockImplementationOnce(async () => {
				fs.renameSync(root, `${root}.previous`);
				ensurePlainRoot(root);
				throw new Error("transient directory gap");
			});
			await expect(readInternalUrl(session, "artifact://0")).rejects.toThrow("Managed root authority changed");
		} finally {
			await owner.close();
		}
	});

	it("rejects a replacement directory installed during the first router yield", async () => {
		const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
		try {
			const root = ensurePlainRoot(owner.getArtifactManager()!.dir);
			writePlainArtifact(root, "0", "note.log", "first");
			const router = InternalUrlRouter.instance();
			const resolve = router.resolve.bind(router);
			spyOn(router, "resolve").mockImplementationOnce((...args) => {
				const pending = resolve(...args);
				fs.renameSync(root, `${root}.previous`);
				writePlainArtifact(ensurePlainRoot(root), "0", "note.log", "other");
				return pending;
			});
			await expect(readInternalUrl(toolSessionFor(owner, tempDir), "artifact://0")).rejects.toThrow(
				"Managed root authority changed",
			);
		} finally {
			await owner.close();
		}
	});

	for (const mode of ["snapshot", "plain"] as const) {
		it(`discards ${mode} bytes if the file changes after router resolution`, async () => {
			const file = path.join(tempDir, "delivery.jsonl");
			await Bun.write(
				file,
				`${JSON.stringify({ type: "session", version: 5, id: "delivery", timestamp: new Date().toISOString(), cwd: tempDir })}\n`,
			);
			const owner =
				mode === "snapshot"
					? await SessionManager.openReadOnlySnapshot(file)
					: SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
			try {
				const root = ensurePlainRoot(owner.getSnapshotArtifactsDir() ?? owner.getArtifactManager()!.dir);
				const leaf = writePlainArtifact(root, "0", "note.log", "old");
				const router = InternalUrlRouter.instance();
				const resolve = router.resolve.bind(router);
				spyOn(router, "resolve").mockImplementationOnce(async (...args) => {
					const result = await resolve(...args);
					fs.renameSync(leaf, `${leaf}.prior`);
					await Bun.write(leaf, "new");
					return result;
				});
				await expect(readInternalUrl(toolSessionFor(owner, tempDir), "artifact://0")).rejects.toThrow(
					"source_changed",
				);
			} finally {
				await owner.close();
			}
		});
	}

	it("uses issued attempt authority instead of reading an identically named successor", async () => {
		const manager = new ArtifactManager(createPlainRoot());
		const attempt = await manager.createAttemptStaging("read-identity");
		const id = await attempt.save("issued", "note");
		const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
		try {
			const session: ToolSession = {
				...toolSessionFor(owner, tempDir),
				getArtifactsDir: () => attempt.dir,
				getArtifactManager: () => attempt,
				getAuthorizedArtifactsDirs: () => [attempt.dir],
				isArtifactManagerAuthorized: candidate => candidate === attempt,
			};
			expect(textOf(await readInternalUrl(session, `artifact://${id}`))).toContain("issued");
			const router = InternalUrlRouter.instance();
			const resolve = router.resolve.bind(router);
			const leaf = path.join(attempt.dir, `${id}.note.log`);
			const spy = spyOn(router, "resolve");
			spy.mockImplementationOnce(async (...args) => {
				const result = await resolve(...args);
				fs.renameSync(leaf, path.join(tempDir, "issued-original"));
				await Bun.write(leaf, "issued");
				fs.chmodSync(leaf, 0o600);
				return result;
			});
			await expect(readInternalUrl(session, `artifact://${id}`)).rejects.toThrow(
				"managed_range_generation_mismatch",
			);
			spy.mockImplementationOnce(async (...args) => {
				const result = await resolve(...args);
				fs.renameSync(attempt.dir, `${attempt.dir}.original`);
				fs.mkdirSync(attempt.dir, { mode: 0o700 });
				await Bun.write(leaf, "other");
				return result;
			});
			await expect(readInternalUrl(session, `artifact://${id}`)).rejects.toThrow(
				/authority changed|binding changed/,
			);
			await expect(readInternalUrl(session, `artifact://${id}`)).rejects.toThrow("artifact_staging_root_changed");
		} finally {
			await owner.close();
		}
	});

	it("caps the materialized range of a path-backed issued attempt with a sparse leaf", async () => {
		const manager = new ArtifactManager(createPlainRoot());
		const attempt = await manager.createAttemptStaging("sparse-read");
		const id = await attempt.save("issued", "note");
		fs.truncateSync(path.join(attempt.dir, `${id}.note.log`), 129 * 1024 * 1024);
		const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
		try {
			const session: ToolSession = {
				...toolSessionFor(owner, tempDir),
				getArtifactsDir: () => attempt.dir,
				getArtifactManager: () => attempt,
				getAuthorizedArtifactsDirs: () => [attempt.dir],
				isArtifactManagerAuthorized: candidate => candidate === attempt,
			};

			const short = textOf(await readInternalUrl(session, `artifact://${id}?range=1-4`));
			expect(short).toContain("ssue");
			expect(short).not.toContain("issued");
			await expect(
				readInternalUrl(session, `artifact://${id}?range=0-${MANAGED_ARTIFACT_MAX_FILE_BYTES}`),
			).rejects.toThrow("artifact_capacity_exceeded");
			const stream = await attempt.openReadStream(id, { start: 0, endExclusive: 6 });
			expect(await new Response(stream).text()).toBe("issued");
		} finally {
			await owner.close();
		}
	});

	it("frames plain SSH URL ranges as untrusted without wrapping ordinary ranges", async () => {
		const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
		try {
			const artifactsDir = owner.getArtifactManager()!.dir;
			ensurePlainRoot(artifactsDir);
			writePlainArtifact(artifactsDir, "0", "ssh.log", "abcREMOTEdef");
			writePlainArtifact(artifactsDir, "1", "note.log", "abcREMOTEdef");

			const session = toolSessionFor(owner, tempDir);
			const remote = textOf(await readInternalUrl(session, "artifact://0?range=3-8"));
			expect(remote.startsWith("<untrusted-content>\n")).toBe(true);
			expect(remote.endsWith("\n</untrusted-content>")).toBe(true);
			expect(remote).toContain("REMOTE");
			expect(remote).not.toContain("abc");
			expect(remote).not.toContain("def");

			const ordinary = textOf(await readInternalUrl(session, "artifact://1?range=3-8"));
			expect(ordinary).toContain("REMOTE");
			expect(ordinary).not.toContain("<untrusted-content>");
		} finally {
			await owner.close();
		}
	});

	it("rejects a plain artifact URL when its primary root is revoked during resolution", async () => {
		const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
		try {
			const artifactsDir = owner.getArtifactManager()!.dir;
			ensurePlainRoot(artifactsDir);
			writePlainArtifact(artifactsDir, "0", "note.log", "plain bytes");
			const base = toolSessionFor(owner, tempDir);

			for (const allowedReads of [1, 2]) {
				let reads = 0;
				const session: ToolSession = {
					...base,
					getArtifactsDir: () => (++reads <= allowedReads ? artifactsDir : null),
					getAuthorizedArtifactsDirs: () => [],
				};
				await expect(readInternalUrl(session, "artifact://0")).rejects.toThrow("not authorized");
			}
		} finally {
			await owner.close();
		}
	});

	it("rejects a plain artifact URL when an explicitly authorized root is revoked during resolution", async () => {
		const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
		try {
			const artifactsDir = owner.getArtifactManager()!.dir;
			ensurePlainRoot(artifactsDir);
			writePlainArtifact(artifactsDir, "0", "note.log", "plain bytes");
			const base = toolSessionFor(owner, tempDir);

			for (const allowedReads of [1, 2]) {
				let reads = 0;
				const session: ToolSession = {
					...base,
					getArtifactsDir: () => null,
					getAuthorizedArtifactsDirs: () => (++reads <= allowedReads ? [artifactsDir] : []),
				};
				await expect(readInternalUrl(session, "artifact://0")).rejects.toThrow("not authorized");
			}
		} finally {
			await owner.close();
		}
	});

	it("rejects a same-byte plain leaf replacement between capture and delivery", async () => {
		const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
		try {
			const artifactsDir = owner.getArtifactManager()!.dir;
			ensurePlainRoot(artifactsDir);
			const artifactPath = writePlainArtifact(artifactsDir, "0", "note.log", "stable bytes");
			let authorizedReads = 0;
			const session: ToolSession = {
				...toolSessionFor(owner, tempDir),
				getArtifactsDir: () => artifactsDir,
				getAuthorizedArtifactsDirs: () => {
					authorizedReads++;
					if (authorizedReads === 4) {
						const replacement = path.join(tempDir, "same-byte-replacement");
						fs.writeFileSync(replacement, "stable bytes", { mode: 0o644 });
						fs.chmodSync(replacement, 0o644);
						fs.renameSync(artifactPath, path.join(tempDir, "same-byte-displaced"));
						fs.renameSync(replacement, artifactPath);
					}
					return [artifactsDir];
				},
			};

			await expect(readInternalUrl(session, "artifact://0")).rejects.toThrow("source_changed");
			expect(authorizedReads).toBeGreaterThanOrEqual(4);
		} finally {
			await owner.close();
		}
	});

	it.skipIf(process.platform === "win32")(
		"rejects a plain root replaced by a symlink between capture and delivery",
		async () => {
			const owner = SessionManager.create(tempDir, SessionManager.explicitDestination(tempDir));
			try {
				const artifactsDir = owner.getArtifactManager()!.dir;
				ensurePlainRoot(artifactsDir);
				writePlainArtifact(artifactsDir, "0", "note.log", "stable bytes");
				const outsideRoot = createPlainRoot("outside-root");
				writePlainArtifact(outsideRoot, "0", "note.log", "outside secret");
				let authorizedReads = 0;
				const session: ToolSession = {
					...toolSessionFor(owner, tempDir),
					getArtifactsDir: () => artifactsDir,
					getAuthorizedArtifactsDirs: () => {
						authorizedReads++;
						if (authorizedReads === 4) {
							fs.renameSync(artifactsDir, path.join(tempDir, "displaced-plain-root"));
							fs.symlinkSync(outsideRoot, artifactsDir);
						}
						return [artifactsDir];
					},
				};

				await expect(readInternalUrl(session, "artifact://0")).rejects.toThrow("Managed root authority changed");
				expect(authorizedReads).toBeGreaterThanOrEqual(4);
			} finally {
				await owner.close();
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"normalizes signed Windows devices when binding explicit artifact roots",
		() => {
			const root = createPlainRoot("signed-windows-artifacts");
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			const rawLstat = fs.lstatSync.bind(fs);
			try {
				Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
				const lstat = spyOn(fs, "lstatSync").mockImplementation(((
					target: fs.PathLike,
					options?: fs.StatSyncOptions,
				) => {
					const stat = rawLstat(target, options) as fs.BigIntStats;
					if (typeof stat.dev !== "bigint" || path.resolve(String(target)) !== path.resolve(root)) return stat;
					return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
						dev: -1n,
					}) as fs.BigIntStats;
				}) as typeof fs.lstatSync);
				const rawStat = rawLstat(root, { bigint: true }) as fs.BigIntStats;
				ManagedSessionScopeTestHooks.resolveDirectoryIdentity = () => ({
					ok: true,
					platform: "win32",
					canonicalPath: root,
					dev: canonicalDeviceId(-1n, "win32").toString(),
					ino: canonicalFileId(rawStat.ino).toString(),
				});
				try {
					const bound = bindArtifactRoot(root);
					if (!bound) throw new Error("Missing explicit artifact root");
					expect(bound.dev).toBe(0xffffffffn);
					expect(() => assertManagedDirectoryRoot(bound)).not.toThrow();
				} finally {
					lstat.mockRestore();
				}
			} finally {
				if (platform) Object.defineProperty(process, "platform", platform);
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"captures full native ReFS identity when binding explicit artifact roots",
		() => {
			const root = createPlainRoot("refs-windows-artifacts");
			const stat = fs.lstatSync(root, { bigint: true });
			const fileId = "0123456789abcdef0123456789abcdef";
			const volumeGuid = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
			ManagedSessionScopeTestHooks.platform = "win32";
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = () => ({
				ok: true,
				platform: "win32",
				canonicalPath: `${volumeGuid}\\artifacts`,
				dev: canonicalDeviceId(stat.dev, "win32").toString(),
				ino: canonicalFileId(stat.ino).toString(),
				fileId,
				fileSystem: "ReFS",
			});
			const bound = bindArtifactRoot(root);
			if (!bound) throw new Error("Missing explicit artifact root");
			expect(bound).toEqual({
				canonicalPath: root,
				dev: canonicalDeviceId(stat.dev, "win32"),
				ino: canonicalFileId(stat.ino),
				fileId,
				fileSystem: "ReFS",
				volumeGuid: volumeGuid.toLowerCase(),
			});
			expect(() => assertManagedDirectoryRoot(bound)).not.toThrow();
		},
	);
});
