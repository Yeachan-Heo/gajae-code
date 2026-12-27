import { afterAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { sessionStateDir } from "@gajae-code/coding-agent/gjc-runtime/session-layout";
import {
	StateWriterTestHooks,
	updateJsonAtomic,
	withWorkflowStateLock,
	writeGuardedJsonAtomic,
	writeGuardedWorkflowEnvelopeAtomic,
	writeJsonAtomic,
} from "@gajae-code/coding-agent/gjc-runtime/state-writer";
import { WORKFLOW_STATE_VERSION } from "@gajae-code/coding-agent/skill-state/workflow-state-contract";
import { flushDirectoryEntryPath } from "@gajae-code/natives";
import { readJson } from "../helpers/read-json";

const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-state-writer-cas-"));
	tempRoots.push(dir);
	return dir;
}

afterAll(async () => {
	await Promise.all(tempRoots.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

describe("state-writer concurrency (issue #646)", () => {
	it("rejects a group/world-writable cwd before creating private durable descendants", async () => {
		if (process.platform !== "linux") return;
		const root = await tempDir();
		await fs.chmod(root, 0o777);
		const target = path.join(".gjc", "private-durable", "state.json");
		const filePath = path.join(root, target);

		const rootStat = await fs.stat(root);
		const uid = process.getuid?.();
		if (uid === undefined) throw new Error("Linux test requires a POSIX uid");
		expect(rootStat.uid).toBe(uid);
		expect(rootStat.mode & 0o022).not.toBe(0);
		await expect(
			writeGuardedJsonAtomic(
				target,
				{ marker: "must-not-publish" },
				{
					cwd: root,
					policy: "source",
					expectedRevision: 0,
					privateDurable: { directory: path.dirname(target) },
				},
			),
		).rejects.toThrow("publication parent is not exclusively owned");
		await expect(fs.lstat(path.join(root, ".gjc"))).rejects.toThrow();
		await expect(fs.lstat(filePath)).rejects.toThrow();
	});

	it("preserves exact private modes when umask removes owner permissions", async () => {
		if (process.platform !== "linux") return;
		const root = await tempDir();
		const target = path.join(".gjc", "private-durable", "state.json");
		const realMkdir = fs.mkdir.bind(fs);
		const realOpen = fs.open.bind(fs);
		const mkdirImplementation = async (...args: Parameters<typeof fs.mkdir>) => {
			const [directory, options] = args;
			const parent = await fs.realpath(path.dirname(String(directory))).catch(() => undefined);
			const relative = parent === undefined ? ".." : path.relative(root, parent);
			const withinRoot =
				relative === "" ||
				(!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
			if (withinRoot && typeof options === "object" && options !== null && options.mode === 0o700)
				return realMkdir(directory, { ...options, mode: 0 });
			return realMkdir(...args);
		};
		const mkdirSpy = spyOn(fs, "mkdir").mockImplementation(mkdirImplementation as typeof fs.mkdir);
		const openImplementation = async (...args: Parameters<typeof fs.open>) => {
			const [file, flags, mode] = args;
			const parent = await fs.realpath(path.dirname(String(file))).catch(() => undefined);
			const relative = parent === undefined ? ".." : path.relative(root, parent);
			const withinRoot =
				relative === "" ||
				(!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
			if (withinRoot && String(file).includes(".tmp.") && flags === "wx" && mode === 0o600)
				return realOpen(file, flags, 0);
			return realOpen(...args);
		};
		const openSpy = spyOn(fs, "open").mockImplementation(openImplementation as typeof fs.open);
		try {
			await writeGuardedJsonAtomic(
				target,
				{ marker: "exact-modes" },
				{
					cwd: root,
					policy: "source",
					expectedRevision: 0,
					lockHeld: true,
					privateDurable: { directory: path.dirname(target) },
				},
			);
		} finally {
			openSpy.mockRestore();
			mkdirSpy.mockRestore();
		}

		expect((await fs.stat(path.join(root, ".gjc"))).mode & 0o777).toBe(0o700);
		expect((await fs.stat(path.join(root, ".gjc", "private-durable"))).mode & 0o777).toBe(0o700);
		expect((await fs.stat(path.join(root, target))).mode & 0o777).toBe(0o600);
	});

	it("anchors publication to the opened parent when its pathname is swapped before rename", async () => {
		if (process.platform !== "linux") return;
		const root = await tempDir();
		const target = path.join(".gjc", "private-durable", "state.json");
		const parent = path.join(root, ".gjc", "private-durable");
		const movedParent = path.join(root, ".gjc", "moved-private-durable");
		const originalRename = fs.rename.bind(fs);
		let swapped = false;
		const renameSpy = spyOn(fs, "rename").mockImplementation(async (source, destination) => {
			if (!swapped && String(source).includes(".tmp.") && path.basename(String(destination)) === "state.json") {
				swapped = true;
				await originalRename(parent, movedParent);
				await fs.mkdir(parent, { mode: 0o700 });
			}
			return originalRename(source, destination);
		});
		try {
			await expect(
				writeGuardedJsonAtomic(
					target,
					{ marker: "descriptor-anchored" },
					{
						cwd: root,
						policy: "source",
						expectedRevision: 0,
						lockHeld: true,
						privateDurable: { directory: path.dirname(target) },
					},
				),
			).rejects.toThrow("state publication requires authoritative reload");
		} finally {
			renameSpy.mockRestore();
		}

		expect(swapped).toBe(true);
		expect(await readJson(path.join(movedParent, "state.json"))).toMatchObject({ marker: "descriptor-anchored" });
		await expect(fs.lstat(path.join(parent, "state.json"))).rejects.toThrow();
	});

	it("serializes private durable CAS calls through one stable target lock", async () => {
		if (process.platform !== "linux") return;
		const root = await tempDir();
		const target = path.join(".gjc", "private-durable", "state.json");
		const options = {
			cwd: root,
			policy: "source" as const,
			expectedRevision: 0,
			privateDurable: { directory: path.dirname(target) },
		};
		const results = await Promise.allSettled([
			writeGuardedJsonAtomic(target, { marker: "first" }, options),
			writeGuardedJsonAtomic(target, { marker: "second" }, options),
		]);

		expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
		expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
		expect((await readJson(path.join(root, target))).state_revision).toBe(1);
	});

	it("updateJsonAtomic does not lose concurrent read-modify-write updates", async () => {
		const root = await tempDir();
		const target = path.relative(root, path.join(sessionStateDir(root, "test-session"), "cas-probe.json"));
		const filePath = path.join(root, target);
		const keys = Array.from({ length: 16 }, (_, index) => `k${index}`);

		// Each mutator yields between read and write, so without serialization
		// every writer reads the same document and the last write wins, silently
		// dropping every other mutation (the TOCTOU in issue #646). The
		// cross-process lock in updateJsonAtomic must serialize these cycles.
		await Promise.all(
			keys.map(key =>
				updateJsonAtomic<Record<string, unknown>>(
					target,
					async current => {
						await sleep(5);
						return { ...(current ?? {}), [key]: true };
					},
					{ cwd: root },
				),
			),
		);

		const final = await readJson(filePath);
		for (const key of keys) {
			expect(final[key]).toBe(true);
		}
		expect(Object.keys(final)).toHaveLength(keys.length);
	});

	it("updateJsonAtomic applies sequential increments without losing any", async () => {
		const root = await tempDir();
		const target = path.relative(root, path.join(sessionStateDir(root, "test-session"), "counter.json"));
		const filePath = path.join(root, target);
		const bumps = 24;

		await Promise.all(
			Array.from({ length: bumps }, () =>
				updateJsonAtomic<{ count?: number }>(
					target,
					async current => {
						const count = typeof current?.count === "number" ? current.count : 0;
						await sleep(2);
						return { count: count + 1 };
					},
					{ cwd: root },
				),
			),
		);

		const final = await readJson(filePath);
		expect(final.count).toBe(bumps);
	});

	it("withWorkflowStateLock serializes mutations of the same resolved target", async () => {
		const root = await tempDir();
		const target = path.relative(root, path.join(sessionStateDir(root, "test-session"), "lock-probe.json"));

		let active = 0;
		let maxActive = 0;
		const runCriticalSection = async (): Promise<void> => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			await sleep(5);
			active -= 1;
		};

		await Promise.all(
			Array.from({ length: 8 }, () => withWorkflowStateLock(target, runCriticalSection, { cwd: root })),
		);

		// If the lock serializes correctly, only one critical section is ever in
		// flight, so the observed peak concurrency stays at 1.
		expect(maxActive).toBe(1);
	});
	it("publishes durable source through a symlinked workspace cwd", async () => {
		if (process.platform === "win32") return;
		const root = await tempDir();
		const real = path.join(root, "real-workspace");
		const alias = path.join(root, "workspace-alias");
		await fs.mkdir(real, { recursive: true });
		await fs.symlink(real, alias, "dir");
		const target = path.join(".gjc", "state", "sessions", "symlink-cwd", "index.json");
		const first = await writeGuardedJsonAtomic(
			target,
			{ marker: "symlinked-cwd" },
			{
				cwd: alias,
				policy: "source",
				expectedRevision: 0,
				lockHeld: true,
				durableSource: true,
			},
		);
		const second = await writeGuardedJsonAtomic(
			target,
			{ marker: "symlinked-cwd-updated" },
			{
				cwd: alias,
				policy: "source",
				expectedRevision: 1,
				lockHeld: true,
				durableSource: true,
			},
		);
		expect(first.written).toBe(true);
		expect(second.written).toBe(true);
		expect(await readJson(path.join(real, target))).toMatchObject({
			marker: "symlinked-cwd-updated",
			state_revision: 2,
		});
	});

	it("rejects a symlinked publication ancestor before writing or renaming", async () => {
		if (process.platform === "win32") return;
		const root = await tempDir();
		const outside = await tempDir();
		const gjcLink = path.join(root, ".gjc");
		await fs.symlink(outside, gjcLink, "dir");
		const renameSpy = spyOn(fs, "rename").mockImplementation(async () => {
			throw new Error("durable publication must not rename through a symlink");
		});
		try {
			await expect(
				writeGuardedJsonAtomic(
					path.join(".gjc", "state", "index.json"),
					{ marker: "escaped" },
					{
						cwd: root,
						policy: "source",
						expectedRevision: 0,
						lockHeld: true,
						durableSource: true,
					},
				),
			).rejects.toThrow(/ELOOP|symbolic|real directory/);
			expect(renameSpy).not.toHaveBeenCalled();
		} finally {
			renameSpy.mockRestore();
		}
		expect(await fs.readdir(outside)).toEqual([]);
	});

	it("rejects a deeper symlinked publication ancestor without touching its target", async () => {
		if (process.platform === "win32") return;
		const root = await tempDir();
		const outside = await tempDir();
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.symlink(outside, path.join(root, ".gjc", "state"), "dir");
		const renameSpy = spyOn(fs, "rename").mockImplementation(async () => {
			throw new Error("durable publication must not rename through a symlink");
		});
		try {
			await expect(
				writeGuardedJsonAtomic(
					path.join(".gjc", "state", "index.json"),
					{ marker: "escaped-deeper" },
					{
						cwd: root,
						policy: "source",
						expectedRevision: 0,
						lockHeld: true,
						durableSource: true,
					},
				),
			).rejects.toThrow(/ELOOP|symbolic|real directory/);
			expect(renameSpy).not.toHaveBeenCalled();
		} finally {
			renameSpy.mockRestore();
		}
		expect(await fs.readdir(outside)).toEqual([]);
	});

	it("writeJsonAtomic durable markers reject symlinked publication ancestors", async () => {
		if (process.platform === "win32") return;
		const root = await tempDir();
		const outside = await tempDir();
		await fs.mkdir(path.join(root, ".gjc"), { recursive: true });
		await fs.symlink(outside, path.join(root, ".gjc", "state"), "dir");
		await expect(
			writeJsonAtomic(path.join(".gjc", "state", "marker.json"), { held: true }, { cwd: root, durable: true }),
		).rejects.toThrow(/ELOOP|symbolic|real directory/);
		expect(await fs.readdir(outside)).toEqual([]);
	});

	it.skipIf(process.platform !== "win32")(
		"flushes the final durable publication barrier at a drive root",
		async () => {
			const root = path.win32.parse(await fs.realpath(os.tmpdir())).root;
			expect(root).toMatch(/^[A-Za-z]:\\$/);
			expect(flushDirectoryEntryPath(root)).toMatchObject({ ok: true });
			expect(flushDirectoryEntryPath(root.slice(0, 2)).ok).toBe(false);
		},
	);

	it("barriers every renamed Win32 durable source directory through the workspace root", async () => {
		const root = await tempDir();
		const target = path.join(".gjc", "state", "sessions", "win32", "index.json");
		const events: string[] = [];
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const originalHook = StateWriterTestHooks.flushWindowsPublicationDirectory;
		const realOpen = fs.open.bind(fs);
		const realRename = fs.rename.bind(fs);
		const openSpy = spyOn(fs, "open").mockImplementation(async (...args) => {
			const handle = await realOpen(...args);
			if (String(args[0]).includes(".json.tmp.") && args[1] === "wx") {
				events.push("temp:open");
				const sync = handle.sync.bind(handle);
				spyOn(handle, "sync").mockImplementation(async () => {
					events.push("temp:sync");
					await sync();
				});
			}
			return handle;
		});
		const renameSpy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
			events.push("rename");
			return realRename(from, to);
		});
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			StateWriterTestHooks.flushWindowsPublicationDirectory = directory => {
				events.push(`barrier:${path.relative(root, directory) || "."}`);
			};
			const result = await writeGuardedJsonAtomic(
				target,
				{ marker: "win32-barrier" },
				{
					cwd: root,
					policy: "source",
					expectedRevision: 0,
					lockHeld: true,
					durableSource: true,
				},
			);
			expect(result.written).toBe(true);
			expect(events).toEqual([
				"temp:open",
				"temp:sync",
				"rename",
				"barrier:.gjc/state/sessions/win32",
				"barrier:.gjc/state/sessions",
				"barrier:.gjc/state",
				"barrier:.gjc",
				"barrier:.",
			]);
			expect(renameSpy).toHaveBeenCalled();
			expect(await readJson(path.join(root, target))).toMatchObject({
				marker: "win32-barrier",
				state_revision: 1,
			});
		} finally {
			StateWriterTestHooks.flushWindowsPublicationDirectory = originalHook;
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
			openSpy.mockRestore();
			renameSpy.mockRestore();
		}
	});

	it("fails closed when a win32 durable source sync fails", async () => {
		const root = await tempDir();
		const target = path.join(".gjc", "state", "sessions", "win32-fail", "index.json");
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const originalHook = StateWriterTestHooks.flushWindowsPublicationDirectory;
		const realOpen = fs.open.bind(fs);
		const openSpy = spyOn(fs, "open").mockImplementation(async (...args) => {
			const handle = await realOpen(...args);
			if (String(args[0]).includes(".json.tmp.") && args[1] === "wx") {
				spyOn(handle, "sync").mockRejectedValueOnce(new Error("injected win32 sync failure"));
			}
			return handle;
		});
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			StateWriterTestHooks.flushWindowsPublicationDirectory = () => {
				throw new Error("barrier must not run after a failed temp sync");
			};
			await expect(
				writeGuardedJsonAtomic(
					target,
					{ marker: "win32-failure" },
					{
						cwd: root,
						policy: "source",
						expectedRevision: 0,
						lockHeld: true,
						durableSource: true,
					},
				),
			).rejects.toThrow("injected win32 sync failure");
			await expect(fs.lstat(path.join(root, target))).rejects.toThrow();
		} finally {
			StateWriterTestHooks.flushWindowsPublicationDirectory = originalHook;
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
			openSpy.mockRestore();
		}
	});

	it("fails closed when the win32 directory durability barrier rejects the publication", async () => {
		const root = await tempDir();
		const target = path.join(".gjc", "state", "sessions", "win32-barrier-fail", "index.json");
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		const originalHook = StateWriterTestHooks.flushWindowsPublicationDirectory;
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			StateWriterTestHooks.flushWindowsPublicationDirectory = directory => {
				if (path.basename(directory) === "win32-barrier-fail") {
					throw new Error("injected win32 barrier failure");
				}
			};
			await expect(
				writeGuardedJsonAtomic(
					target,
					{ marker: "win32-barrier-failure" },
					{
						cwd: root,
						policy: "source",
						expectedRevision: 0,
						lockHeld: true,
						durableSource: true,
					},
				),
			).rejects.toThrow("injected win32 barrier failure");
		} finally {
			StateWriterTestHooks.flushWindowsPublicationDirectory = originalHook;
			if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		}
	});

	it("returns the lock-owned stamped workflow envelope without rereading the file", async () => {
		const root = await tempDir();
		const target = path.relative(root, path.join(sessionStateDir(root, "test-session"), "stamped-probe.json"));
		const filePath = path.join(root, target);
		const envelope = (marker: string, updatedAt: string): Record<string, unknown> => ({
			skill: "ralplan",
			version: WORKFLOW_STATE_VERSION,
			active: true,
			current_phase: "planner",
			updated_at: updatedAt,
			marker,
		});
		const receipt = (marker: string) => ({
			cwd: root,
			skill: "ralplan" as const,
			owner: "gjc-state-cli" as const,
			command: `test ${marker}`,
			sessionId: "test-session",
			mutationId: `state-writer-cas:${marker}`,
		});

		const first = await writeGuardedWorkflowEnvelopeAtomic(target, envelope("first", "2026-01-01T00:00:00.000Z"), {
			cwd: root,
			policy: "source",
			receipt: receipt("first"),
		});
		const second = await writeGuardedWorkflowEnvelopeAtomic(target, envelope("second", "2026-01-01T00:00:01.000Z"), {
			cwd: root,
			policy: "source",
			receipt: receipt("second"),
		});

		if (!first.written) throw new Error("first write unexpectedly stale-skipped");
		if (!second.written) throw new Error("second write unexpectedly stale-skipped");
		const firstStamped = first.stamped as Record<string, unknown>;
		expect(firstStamped.marker).toBe("first");
		expect(firstStamped.state_revision).toBe(1);
		expect((firstStamped.receipt as Record<string, unknown>).mutation_id).toBe("state-writer-cas:first");

		const final = await readJson(filePath);
		expect(final.marker).toBe("second");
		expect(final.state_revision).toBe(2);
	});
});
