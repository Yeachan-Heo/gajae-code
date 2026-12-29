import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	InternalUrlRouter,
	initializeLocalRoot,
	LocalProtocolHandler,
	resolveLocalRoot,
	resolveLocalUrlToPath,
} from "@gajae-code/coding-agent/internal-urls";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import type { NativeNoReplaceResult } from "@gajae-code/natives";
import * as natives from "@gajae-code/natives";
import { getLocalRootsDir } from "@gajae-code/utils";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "local-protocol-"));
	try {
		return await fn(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

async function withLocalRoot<T>(sessionId: string, fn: (root: string) => Promise<T>): Promise<T> {
	const root = resolveLocalRoot({ getSessionId: () => sessionId });
	await fs.rm(root, { recursive: true, force: true });
	await fs.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
	await fs.chmod(path.dirname(root), 0o700);
	await fs.mkdir(root, { mode: 0o700 });

	try {
		return await fn(root);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

function localOptions(sessionId: string, artifactsDir: string) {
	return { getArtifactsDir: () => artifactsDir, isManagedDestination: () => true, getSessionId: () => sessionId };
}

function withForeignOwner(real: nodeFs.Stats): nodeFs.Stats {
	const uid = (process.getuid?.() ?? 0) + 1;
	const mode = (real.mode & ~0o777) | 0o755;
	return new Proxy(real, {
		get(target, prop, receiver) {
			if (prop === "uid") return uid;
			if (prop === "mode") return mode;
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function withForeignOwnerStat<T>(foreignPath: string, fn: () => Promise<T>): Promise<T> {
	const wanted = path.resolve(foreignPath);
	const lstat = fs.lstat.bind(fs);
	const lstatSync = nodeFs.lstatSync.bind(nodeFs);
	const matches = (target: nodeFs.PathLike) => path.resolve(String(target)) === wanted;
	const asyncSpy = vi.spyOn(fs, "lstat").mockImplementation((async (
		target: nodeFs.PathLike,
		options?: nodeFs.StatOptions,
	) => {
		const stat = await lstat(target, options);
		return matches(target) && !options?.bigint ? withForeignOwner(stat as nodeFs.Stats) : stat;
	}) as unknown as typeof fs.lstat);
	const syncSpy = vi.spyOn(nodeFs, "lstatSync").mockImplementation(((
		target: nodeFs.PathLike,
		options?: nodeFs.StatOptions,
	) => {
		const stat = lstatSync(target, options);
		return matches(target) && !options?.bigint ? withForeignOwner(stat as nodeFs.Stats) : stat;
	}) as unknown as typeof nodeFs.lstatSync);
	try {
		return await fn();
	} finally {
		asyncSpy.mockRestore();
		syncSpy.mockRestore();
	}
}

function trackFileSyncs(options: { failSync?: (target: string) => boolean; onSync?: (target: string) => void } = {}): {
	syncs: string[];
	restore: () => void;
} {
	const realOpen = fs.open.bind(fs) as (...parameters: unknown[]) => Promise<fs.FileHandle>;
	const syncs: string[] = [];
	const spy = vi.spyOn(fs, "open").mockImplementation((async (target: nodeFs.PathLike, ...args: unknown[]) => {
		const handle = await realOpen(target, ...args);
		const resolved = path.resolve(String(target));
		return new Proxy(handle, {
			get(fileHandle, property) {
				if (property === "sync") {
					return async () => {
						options.onSync?.(resolved);
						if (options.failSync?.(resolved)) {
							throw Object.assign(new Error(`simulated sync failure for ${resolved}`), { code: "EIO" });
						}
						await fileHandle.sync();
						syncs.push(resolved);
					};
				}
				const value = Reflect.get(fileHandle, property, fileHandle);
				return typeof value === "function" ? value.bind(fileHandle) : value;
			},
		}) as fs.FileHandle;
	}) as unknown as typeof fs.open);
	return { syncs, restore: () => spy.mockRestore() };
}

it("keeps explicit local roots under artifacts while managed roots stay external", async () => {
	await withTempDir(async artifactsDir => {
		const sessionId = `routing-${path.basename(artifactsDir)}`;
		expect(resolveLocalRoot({ getArtifactsDir: () => artifactsDir, getSessionId: () => sessionId })).toBe(
			path.join(artifactsDir, "local"),
		);
		expect(
			resolveLocalRoot({
				getArtifactsDir: () => artifactsDir,
				isManagedDestination: () => true,
				getSessionId: () => sessionId,
			}),
		).toBe(path.join(getLocalRootsDir(), sessionId));
	});
});

it("resolves managed roots from the session's configured agent directory", async () => {
	await withTempDir(async agentDir => {
		const sessionId = `profile-${path.basename(agentDir)}`;
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const expectedRoot = path.join(getLocalRootsDir(agentDir), sessionId);

		expect(resolveLocalRoot(options)).toBe(expectedRoot);
		await initializeLocalRoot(options);
		expect(await fs.readFile(path.join(expectedRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("absent\n");
	});
});

it("initializes a managed root when the configured temporary directory is missing", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "removed-tmp");
		const sessionId = `missing-temp-${crypto.randomUUID()}`;
		await fs.mkdir(temporaryRoot);
		await fs.rm(temporaryRoot, { recursive: true });

		const script = `
import { initializeLocalRoot } from "./src/internal-urls/local-protocol.ts";

const options = {
  getAgentDir: () => process.env.GJC_CODING_AGENT_DIR,
  getSessionId: () => ${JSON.stringify(sessionId)},
  isManagedDestination: () => true,
};
console.log(await initializeLocalRoot(options));
`;
		const proc = Bun.spawn(["bun", "-e", script], {
			cwd: path.resolve(import.meta.dir, "../.."),
			env: {
				...process.env,
				GJC_CODING_AGENT_DIR: agentDir,
				TMPDIR: temporaryRoot,
				TMP: temporaryRoot,
				TEMP: temporaryRoot,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`missing-temp local-root initialization exited ${code}\n${stdout}\n${stderr}`);

		const localRoot = path.join(agentDir, "local", sessionId);
		expect(stdout.trim()).toBe(localRoot);
		expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("absent\n");
	});
});

it("keeps managed local data when temporary storage is cleaned", async () => {
	const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "local-protocol-persistent-"));
	const agentDir = path.join(sandbox, "agent");
	const tmpDir = path.join(sandbox, "tmp");
	const sessionId = `persistent-${crypto.randomUUID()}`;
	await fs.mkdir(tmpDir, { recursive: true });
	try {
		const script = `
import * as fs from "node:fs/promises";
import { initializeLocalRoot, resolveLocalRoot, resolveLocalUrlToPath } from "./src/internal-urls/local-protocol.ts";

const options = { getSessionId: () => ${JSON.stringify(sessionId)}, isManagedDestination: () => true };
const root = resolveLocalRoot(options);
await initializeLocalRoot(options);
await fs.writeFile(resolveLocalUrlToPath("local://helper.py", options), "retained helper");
await fs.rm(process.env.TMPDIR, { recursive: true, force: true });
console.log(root);
`;
		const proc = Bun.spawn(["bun", "-e", script], {
			cwd: path.resolve(import.meta.dir, "../.."),
			env: { ...process.env, GJC_CODING_AGENT_DIR: agentDir, TMPDIR: tmpDir },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`persistent local-root probe exited ${code}\n${stdout}\n${stderr}`);
		const root = stdout.trim();
		expect(root).toBe(path.join(agentDir, "local", sessionId));
		expect(await fs.readFile(path.join(root, "helper.py"), "utf8")).toBe("retained helper");
		await expect(fs.stat(tmpDir)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await fs.rm(sandbox, { recursive: true, force: true });
	}
});

it("migrates an existing managed root out of temporary storage", async () => {
	const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "local-protocol-old-root-"));
	const agentDir = path.join(sandbox, "agent");
	const tmpDir = path.join(sandbox, "tmp");
	const sessionId = `old-root-${crypto.randomUUID()}`;
	await fs.mkdir(tmpDir, { recursive: true });
	try {
		const script = `
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { initializeLocalRoot, resolveLocalRoot, resolveLocalUrlToPath } from "./src/internal-urls/local-protocol.ts";

const sessionId = ${JSON.stringify(sessionId)};
const oldRoot = path.join(os.tmpdir(), "gjc-local", sessionId);
await fs.mkdir(oldRoot, { recursive: true, mode: 0o700 });
await fs.chmod(path.dirname(oldRoot), 0o700);
await fs.chmod(oldRoot, 0o700);
await fs.writeFile(path.join(oldRoot, "handoff.json"), "preserved handoff", { mode: 0o600 });
await fs.writeFile(path.join(oldRoot, ".gjc-local-legacy-migrated-v1"), "verified\\n", { mode: 0o600 });
const managedSnapshot = { rootDev: "1", rootIno: "2", entries: [] };
let managedSourceRetired = false;
const options = {
  getAgentDir: () => process.env.GJC_CODING_AGENT_DIR,
  getSessionId: () => sessionId,
  isManagedDestination: () => true,
  getManagedLegacyLocalMigrationSource: () => ({
    hasLegacySourceSync: () => true,
    capture: async () => ({
      snapshot: managedSnapshot,
      entries: [
        { relativePath: "", kind: "directory" },
        {
          relativePath: "artifact-handoff.json",
          kind: "file",
          bytes: Buffer.from("artifact handoff"),
          sha256: "a8b625653a58b17e51ed54aa79c0d189a1bed026b73185073dd4b18ec18e2f45",
        },
      ],
    }),
    retire: () => { managedSourceRetired = true; },
  }),
};
try {
  resolveLocalUrlToPath("local://handoff.json", {
    ...options,
    getManagedLegacyLocalMigrationSource: () => null,
  });
  throw new Error("synchronous resolution bypassed legacy migration");
} catch (error) {
  if (!String(error).includes("legacy migration must complete")) throw error;
}
await initializeLocalRoot(options);
const root = resolveLocalRoot(options);
if ((await fs.readFile(path.join(root, "handoff.json"), "utf8")) !== "preserved handoff") {
  throw new Error("legacy managed root content was not preserved");
}
if ((await fs.readFile(path.join(root, "artifact-handoff.json"), "utf8")) !== "artifact handoff") {
  throw new Error("artifact legacy-local content was not preserved");
}
if (!managedSourceRetired) throw new Error("artifact legacy-local source was not retired");
try {
  await fs.lstat(oldRoot);
  throw new Error("legacy managed root was not retired");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
console.log(root);
`;
		const proc = Bun.spawn(["bun", "-e", script], {
			cwd: path.resolve(import.meta.dir, "../.."),
			env: { ...process.env, GJC_CODING_AGENT_DIR: agentDir, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`old local-root migration exited ${code}\n${stdout}\n${stderr}`);
		const root = stdout.trim();
		expect(root).toBe(path.join(agentDir, "local", sessionId));
		expect(await fs.readFile(path.join(root, "handoff.json"), "utf8")).toBe("preserved handoff");
		expect(["verified\n", "cleanup_pending\n"]).toContain(
			await fs.readFile(path.join(root, ".gjc-local-legacy-migrated-v1"), "utf8"),
		);
		await expect(fs.lstat(path.join(tmpDir, "gjc-local", sessionId))).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await fs.rm(sandbox, { recursive: true, force: true });
	}
});

it("ignores a legacy temporary parent owned by another account", async () => {
	if (process.platform === "win32") return;
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `foreign-legacy-parent-${crypto.randomUUID()}`;
		const legacyParent = path.join(temporaryRoot, "gjc-local");
		const legacyRoot = path.join(legacyParent, sessionId);
		await fs.mkdir(legacyRoot, { recursive: true, mode: 0o700 });
		await fs.chmod(legacyParent, 0o755);
		await fs.chmod(legacyRoot, 0o700);
		await fs.writeFile(path.join(legacyRoot, "foreign.json"), '{"foreign":true}', { mode: 0o600 });
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await withForeignOwnerStat(legacyParent, async () => {
				const localRoot = resolveLocalRoot(options);
				expect(resolveLocalUrlToPath("local://foreign.json", options)).toBe(path.join(localRoot, "foreign.json"));
				await expect(initializeLocalRoot(options)).resolves.toBe(await fs.realpath(localRoot));
				await expect(fs.lstat(path.join(localRoot, "foreign.json"))).rejects.toMatchObject({ code: "ENOENT" });
			});
			// The foreign legacy data was neither copied nor retired.
			expect(await fs.readFile(path.join(legacyRoot, "foreign.json"), "utf8")).toBe('{"foreign":true}');
		} finally {
			temporaryDirectory.mockRestore();
		}
	});
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"ignores an unreadable legacy temporary parent instead of failing local://",
	async () => {
		await withTempDir(async sandbox => {
			const agentDir = path.join(sandbox, "agent");
			const temporaryRoot = path.join(sandbox, "tmp");
			const sessionId = `inaccessible-legacy-parent-${crypto.randomUUID()}`;
			const legacyParent = path.join(temporaryRoot, "gjc-local");
			const legacyRoot = path.join(legacyParent, sessionId);
			await fs.mkdir(legacyRoot, { recursive: true, mode: 0o700 });
			await fs.chmod(legacyParent, 0o700);
			await fs.chmod(legacyRoot, 0o700);
			await fs.writeFile(path.join(legacyRoot, "foreign.json"), '{"foreign":true}', { mode: 0o600 });
			await fs.chmod(legacyParent, 0o000);
			const options = {
				getAgentDir: () => agentDir,
				getSessionId: () => sessionId,
				isManagedDestination: () => true,
			};
			const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
			try {
				const localRoot = resolveLocalRoot(options);
				expect(resolveLocalUrlToPath("local://foreign.json", options)).toBe(path.join(localRoot, "foreign.json"));
				await expect(initializeLocalRoot(options)).resolves.toBe(await fs.realpath(localRoot));
				expect(resolveLocalUrlToPath("local://foreign.json", options)).toBe(path.join(localRoot, "foreign.json"));
				await expect(fs.lstat(path.join(localRoot, "foreign.json"))).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				temporaryDirectory.mockRestore();
				await fs.chmod(legacyParent, 0o700);
			}
			expect(await fs.readFile(path.join(legacyRoot, "foreign.json"), "utf8")).toBe('{"foreign":true}');
		});
	},
);

it("merges disjoint files from overlapping temporary and artifacts legacy roots", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `legacy-merge-${crypto.randomUUID()}`;
		const previousRoot = path.join(temporaryRoot, "gjc-local", sessionId);
		const artifactsDir = path.join(sandbox, "artifacts", sessionId);
		const artifactsLocalRoot = path.join(artifactsDir, "local");
		await fs.mkdir(path.join(previousRoot, "handoffs"), { recursive: true, mode: 0o700 });
		await fs.chmod(path.dirname(previousRoot), 0o700);
		await fs.chmod(previousRoot, 0o700);
		await fs.writeFile(path.join(previousRoot, "handoffs", "from-temp.json"), "temporary handoff", {
			mode: 0o600,
		});
		await fs.mkdir(path.join(artifactsLocalRoot, "handoffs"), { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(artifactsLocalRoot, "handoffs", "from-artifacts.json"), "artifact handoff", {
			mode: 0o600,
		});

		const options = {
			getAgentDir: () => agentDir,
			getArtifactsDir: () => artifactsDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await initializeLocalRoot(options);
		} finally {
			temporaryDirectory.mockRestore();
		}

		const localRoot = resolveLocalRoot(options);
		expect(await fs.readFile(path.join(localRoot, "handoffs", "from-temp.json"), "utf8")).toBe("temporary handoff");
		expect(await fs.readFile(path.join(localRoot, "handoffs", "from-artifacts.json"), "utf8")).toBe(
			"artifact handoff",
		);
		await expect(fs.lstat(previousRoot)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.lstat(artifactsLocalRoot)).rejects.toMatchObject({ code: "ENOENT" });
	});
});

it("merges disjoint managed legacy source entries into a shared directory and succeeds on retry", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `managed-merge-${crypto.randomUUID()}`;
		const previousRoot = path.join(temporaryRoot, "gjc-local", sessionId);
		await fs.mkdir(path.join(previousRoot, "handoffs"), { recursive: true, mode: 0o700 });
		await fs.chmod(path.dirname(previousRoot), 0o700);
		await fs.chmod(previousRoot, 0o700);
		await fs.writeFile(path.join(previousRoot, "handoffs", "from-temp.json"), "temporary handoff", {
			mode: 0o600,
		});

		const managedPayload = Buffer.from("managed handoff");
		const managedSha256 = createHash("sha256").update(managedPayload).digest("hex");
		let retireCalls = 0;
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
			getManagedLegacyLocalMigrationSource: () => ({
				hasLegacySourceSync: () => true,
				capture: async () => ({
					snapshot: { rootDev: "1", rootIno: "2", entries: [] } as never,
					entries: [
						{ relativePath: "", kind: "directory" as const },
						{ relativePath: "handoffs", kind: "directory" as const },
						{
							relativePath: "handoffs/from-managed.json",
							kind: "file" as const,
							bytes: managedPayload,
							sha256: managedSha256,
						},
					],
				}),
				retire: () => {
					retireCalls++;
					if (retireCalls === 1) throw new Error("simulated managed retirement interruption");
				},
			}),
		};
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await expect(initializeLocalRoot(options)).rejects.toThrow("simulated managed retirement interruption");
			await expect(fs.lstat(previousRoot)).rejects.toMatchObject({ code: "ENOENT" });
			await initializeLocalRoot(options);
		} finally {
			temporaryDirectory.mockRestore();
		}

		const localRoot = resolveLocalRoot(options);
		expect(await fs.readFile(path.join(localRoot, "handoffs", "from-temp.json"), "utf8")).toBe("temporary handoff");
		expect(await fs.readFile(path.join(localRoot, "handoffs", "from-managed.json"), "utf8")).toBe("managed handoff");
		expect(retireCalls).toBe(2);
		expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("verified\n");
	});
});

it("recovers temporary staging before migrating artifacts after temporary-root cleanup", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `legacy-staging-retry-${crypto.randomUUID()}`;
		const previousRoot = path.join(temporaryRoot, "gjc-local", sessionId);
		const artifactsDir = path.join(sandbox, "artifacts", sessionId);
		const artifactsLocalRoot = path.join(artifactsDir, "local");
		const options = {
			getAgentDir: () => agentDir,
			getArtifactsDir: () => artifactsDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const localRoot = resolveLocalRoot(options);
		const stagingIdentity = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const interruptedStaging = path.join(
			path.dirname(localRoot),
			`.gjc-local-migration-${stagingIdentity}-temporary.ready`,
		);
		await fs.mkdir(path.dirname(localRoot), { recursive: true, mode: 0o700 });
		await fs.chmod(path.dirname(localRoot), 0o700);
		await fs.mkdir(previousRoot, { recursive: true, mode: 0o700 });
		await fs.chmod(path.dirname(previousRoot), 0o700);
		await fs.chmod(previousRoot, 0o700);
		await fs.writeFile(path.join(previousRoot, "temp-only.json"), "temporary payload", { mode: 0o600 });
		await fs.mkdir(interruptedStaging, { mode: 0o700 });
		await fs.writeFile(path.join(interruptedStaging, "temp-only.json"), "temporary payload", { mode: 0o600 });
		await fs.mkdir(artifactsLocalRoot, { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(artifactsLocalRoot, "artifact-only.json"), "artifact payload", { mode: 0o600 });

		// The prior process staged temporary data and then the temporary root was swept.
		await fs.rm(previousRoot, { recursive: true });
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await initializeLocalRoot(options);
		} finally {
			temporaryDirectory.mockRestore();
		}

		expect(await fs.readFile(path.join(localRoot, "temp-only.json"), "utf8")).toBe("temporary payload");
		expect(await fs.readFile(path.join(localRoot, "artifact-only.json"), "utf8")).toBe("artifact payload");
		expect(["verified\n", "cleanup_pending\n"]).toContain(
			await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8"),
		);
		await expect(fs.lstat(interruptedStaging)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.lstat(artifactsLocalRoot)).rejects.toMatchObject({ code: "ENOENT" });
	});
});

it("preserves literal backslashes in migrated POSIX filenames", async () => {
	if (process.platform === "win32") return;
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const sessionId = `legacy-backslash-${crypto.randomUUID()}`;
		const artifactsDir = path.join(sandbox, "artifacts", sessionId);
		const artifactsLocalRoot = path.join(artifactsDir, "local");
		const literalName = "report\\raw.json";
		await fs.mkdir(artifactsLocalRoot, { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(artifactsLocalRoot, literalName), "literal backslash", { mode: 0o600 });
		const options = {
			getAgentDir: () => agentDir,
			getArtifactsDir: () => artifactsDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};

		await initializeLocalRoot(options);

		const localRoot = resolveLocalRoot(options);
		expect(await fs.readFile(path.join(localRoot, literalName), "utf8")).toBe("literal backslash");
		expect(["verified\n", "cleanup_pending\n"]).toContain(
			await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8"),
		);
		await expect(fs.lstat(artifactsLocalRoot)).rejects.toMatchObject({ code: "ENOENT" });
	});
});

it("preserves conflicting files when overlapping legacy directories cannot merge", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `legacy-conflict-${crypto.randomUUID()}`;
		const previousRoot = path.join(temporaryRoot, "gjc-local", sessionId);
		const artifactsDir = path.join(sandbox, "artifacts", sessionId);
		const artifactsLocalRoot = path.join(artifactsDir, "local");
		await fs.mkdir(path.join(previousRoot, "handoffs"), { recursive: true, mode: 0o700 });
		await fs.chmod(path.dirname(previousRoot), 0o700);
		await fs.chmod(previousRoot, 0o700);
		await fs.writeFile(path.join(previousRoot, "handoffs", "shared.json"), "temporary version", {
			mode: 0o600,
		});
		await fs.mkdir(path.join(artifactsLocalRoot, "handoffs"), { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(artifactsLocalRoot, "handoffs", "shared.json"), "artifact version", {
			mode: 0o600,
		});

		const options = {
			getAgentDir: () => agentDir,
			getArtifactsDir: () => artifactsDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await expect(initializeLocalRoot(options)).rejects.toThrow("destination is ambiguous");
		} finally {
			temporaryDirectory.mockRestore();
		}

		const localRoot = resolveLocalRoot(options);
		expect(await fs.readFile(path.join(localRoot, "handoffs", "shared.json"), "utf8")).toBe("temporary version");
		expect(await fs.readFile(path.join(artifactsLocalRoot, "handoffs", "shared.json"), "utf8")).toBe(
			"artifact version",
		);
		await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
});

it("serializes first managed-root migration across independent processes", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `cross-process-${crypto.randomUUID()}`;
		const legacyRoot = path.join(temporaryRoot, "gjc-local", sessionId);
		const legacyPayload = path.join(legacyRoot, "payloads");
		const payloadCount = 512;
		const payload = Buffer.alloc(64 * 1024, "x");
		await fs.mkdir(legacyPayload, { recursive: true, mode: 0o700 });
		await fs.chmod(path.dirname(legacyRoot), 0o700);
		await fs.chmod(legacyRoot, 0o700);
		for (let index = 0; index < payloadCount; index++) {
			await fs.writeFile(path.join(legacyPayload, `item-${String(index).padStart(4, "0")}.bin`), payload, {
				mode: 0o600,
			});
		}

		const localRoot = path.join(agentDir, "local", sessionId);
		const stagingName = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const stagingPayload = path.join(
			path.dirname(localRoot),
			`.gjc-local-migration-${stagingName}-temporary`,
			"payloads",
		);
		const script = `
import { initializeLocalRoot } from "./src/internal-urls/local-protocol.ts";

const options = {
  getAgentDir: () => process.env.GJC_CODING_AGENT_DIR,
  getSessionId: () => ${JSON.stringify(sessionId)},
  isManagedDestination: () => true,
};
console.log(await initializeLocalRoot(options));
`;
		const startMigration = () =>
			Bun.spawn(["bun", "-e", script], {
				cwd: path.resolve(import.meta.dir, "../.."),
				env: {
					...process.env,
					GJC_CODING_AGENT_DIR: agentDir,
					TMPDIR: temporaryRoot,
					TMP: temporaryRoot,
					TEMP: temporaryRoot,
				},
				stdout: "pipe",
				stderr: "pipe",
			});

		const first = startMigration();
		const firstStdout = new Response(first.stdout).text();
		const firstStderr = new Response(first.stderr).text();
		const firstExit = first.exited;
		const copyDeadline = Date.now() + 30_000;
		let copiedEntries = 0;
		while (Date.now() < copyDeadline && copiedEntries < 2) {
			try {
				copiedEntries = (await fs.readdir(stagingPayload)).length;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			if (copiedEntries < 2) await Bun.sleep(2);
		}
		expect(copiedEntries).toBeGreaterThanOrEqual(2);

		const second = startMigration();
		const secondStdout = new Response(second.stdout).text();
		const secondStderr = new Response(second.stderr).text();
		const secondExit = second.exited;
		const [firstOutput, firstError, firstCode, secondOutput, secondError, secondCode] = await Promise.all([
			firstStdout,
			firstStderr,
			firstExit,
			secondStdout,
			secondStderr,
			secondExit,
		]);
		if (firstCode !== 0)
			throw new Error(`first local-root migration exited ${firstCode}\n${firstOutput}\n${firstError}`);
		if (secondCode !== 0)
			throw new Error(`second local-root migration exited ${secondCode}\n${secondOutput}\n${secondError}`);

		expect(firstOutput.trim()).toBe(localRoot);
		expect(secondOutput.trim()).toBe(localRoot);
		expect(await fs.readFile(path.join(localRoot, "payloads", "item-0000.bin"))).toEqual(payload);
		expect(await fs.readFile(path.join(localRoot, "payloads", "item-0511.bin"))).toEqual(payload);
		expect(await fs.readdir(path.join(localRoot, "payloads"))).toHaveLength(payloadCount);
		expect(["verified\n", "cleanup_pending\n"]).toContain(
			await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8"),
		);
		await expect(fs.lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
	});
});

it("recovers validated migration staging after the legacy temporary root disappears", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `staging-recovery-${crypto.randomUUID()}`;
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const localRoot = resolveLocalRoot(options);
		const scratchParent = path.dirname(localRoot);
		await fs.mkdir(temporaryRoot, { recursive: true });
		await fs.mkdir(scratchParent, { recursive: true, mode: 0o700 });
		await fs.chmod(scratchParent, 0o700);
		await fs.mkdir(localRoot, { mode: 0o700 });
		const stagingName = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const staging = path.join(scratchParent, `.gjc-local-migration-${stagingName}-temporary`);
		await fs.mkdir(staging, { mode: 0o700 });
		await fs.writeFile(path.join(localRoot, "01-installed"), "already published", { mode: 0o600 });
		await fs.writeFile(path.join(staging, "01-installed"), "already published", { mode: 0o600 });
		await fs.mkdir(path.join(staging, "nested"), { mode: 0o700 });
		const pending = path.join(staging, "nested", "02-pending");
		await fs.writeFile(pending, "still", { mode: 0o600 });

		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await expect(initializeLocalRoot(options)).rejects.toThrow("Incomplete local:// migration staging");
			expect(await fs.readFile(pending, "utf8")).toBe("still");
			await expect(fs.lstat(path.join(localRoot, "nested"))).rejects.toMatchObject({ code: "ENOENT" });
			await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
				code: "ENOENT",
			});
			await fs.writeFile(pending, "still recoverable");
			await fs.rename(staging, `${staging}.ready`);
			await initializeLocalRoot(options);
		} finally {
			temporaryDirectory.mockRestore();
		}

		expect(await fs.readFile(path.join(localRoot, "01-installed"), "utf8")).toBe("already published");
		expect(await fs.readFile(path.join(localRoot, "nested", "02-pending"), "utf8")).toBe("still recoverable");
		expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("verified\n");
		await expect(fs.lstat(`${staging}.ready`)).rejects.toMatchObject({ code: "ENOENT" });
	});
});

it("recovers a fully copied unready staging tree from its persisted manifest after source loss", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `unready-recover-${crypto.randomUUID()}`;
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const localRoot = resolveLocalRoot(options);
		const scratchParent = path.dirname(localRoot);
		await fs.mkdir(temporaryRoot, { recursive: true });
		await fs.mkdir(localRoot, { recursive: true, mode: 0o700 });
		await fs.chmod(scratchParent, 0o700);
		const stagingName = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const pending = path.join(scratchParent, `.gjc-local-migration-${stagingName}-temporary`);
		const payload = Buffer.from("recovered unready stage");
		await fs.mkdir(pending, { mode: 0o700 });
		await fs.writeFile(path.join(pending, "handoff.json"), payload, { mode: 0o600 });
		await fs.writeFile(
			`${pending}.manifest`,
			`${JSON.stringify({
				version: 1,
				entries: [
					{ relativePath: "", kind: "directory" },
					{
						relativePath: "handoff.json",
						kind: "file",
						size: String(payload.byteLength),
						sha256: createHash("sha256").update(payload).digest("hex"),
					},
				],
			})}\n`,
			{ mode: 0o600 },
		);
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await initializeLocalRoot(options);
		} finally {
			temporaryDirectory.mockRestore();
		}

		expect(await fs.readFile(path.join(localRoot, "handoff.json"), "utf8")).toBe("recovered unready stage");
		expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("verified\n");
		await expect(fs.lstat(pending)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.lstat(`${pending}.ready`)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.lstat(`${pending}.manifest`)).rejects.toMatchObject({ code: "ENOENT" });
	});
});

it("continues rejecting an unready stage whose contents do not match its manifest", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `unready-mismatch-${crypto.randomUUID()}`;
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const localRoot = resolveLocalRoot(options);
		const scratchParent = path.dirname(localRoot);
		await fs.mkdir(temporaryRoot, { recursive: true });
		await fs.mkdir(localRoot, { recursive: true, mode: 0o700 });
		await fs.chmod(scratchParent, 0o700);
		const stagingName = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const pending = path.join(scratchParent, `.gjc-local-migration-${stagingName}-temporary`);
		const payload = Buffer.from("partial payload");
		await fs.mkdir(pending, { mode: 0o700 });
		await fs.writeFile(path.join(pending, "handoff.json"), payload, { mode: 0o600 });
		await fs.writeFile(
			`${pending}.manifest`,
			`${JSON.stringify({
				version: 1,
				entries: [
					{ relativePath: "", kind: "directory" },
					{
						relativePath: "handoff.json",
						kind: "file",
						size: String(payload.byteLength),
						sha256: createHash("sha256").update("expected full payload").digest("hex"),
					},
				],
			})}\n`,
			{ mode: 0o600 },
		);
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await expect(initializeLocalRoot(options)).rejects.toThrow("Incomplete local:// migration staging");
		} finally {
			temporaryDirectory.mockRestore();
		}
		await expect(fs.lstat(pending)).resolves.toBeDefined();
		await expect(fs.lstat(path.join(localRoot, "handoff.json"))).rejects.toMatchObject({ code: "ENOENT" });
	});
});

it("leaves conflicting source-absent migration staging untouched", async () => {
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		const sessionId = `staging-conflict-${crypto.randomUUID()}`;
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const localRoot = resolveLocalRoot(options);
		const scratchParent = path.dirname(localRoot);
		await fs.mkdir(temporaryRoot, { recursive: true });
		await fs.mkdir(scratchParent, { recursive: true, mode: 0o700 });
		await fs.chmod(scratchParent, 0o700);
		await fs.mkdir(localRoot, { mode: 0o700 });
		const stagingName = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const staging = path.join(scratchParent, `.gjc-local-migration-${stagingName}-artifacts.ready`);
		await fs.mkdir(staging, { mode: 0o700 });
		await fs.writeFile(path.join(localRoot, "handoff.json"), "current destination", { mode: 0o600 });
		await fs.writeFile(path.join(staging, "handoff.json"), "recoverable staged data", { mode: 0o600 });

		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await expect(initializeLocalRoot(options)).rejects.toThrow(
				"Legacy local:// migration destination is ambiguous",
			);
		} finally {
			temporaryDirectory.mockRestore();
		}

		expect(await fs.readFile(path.join(localRoot, "handoff.json"), "utf8")).toBe("current destination");
		expect(await fs.readFile(path.join(staging, "handoff.json"), "utf8")).toBe("recoverable staged data");
		await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
});

it("does not settle an absent marker while completed migration staging is retained", async () => {
	const sessionId = `staging-sync-${crypto.randomUUID()}`;
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		await fs.mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const localRoot = resolveLocalRoot(options);
		const scratchParent = path.dirname(localRoot);
		await fs.mkdir(scratchParent, { recursive: true, mode: 0o700 });
		await fs.chmod(scratchParent, 0o700);
		await fs.mkdir(localRoot, { mode: 0o700 });
		const stagingName = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const ready = path.join(scratchParent, `.gjc-local-migration-${stagingName}-artifacts.ready`);
		await fs.mkdir(ready, { mode: 0o700 });
		await fs.writeFile(path.join(ready, "recovered.txt"), "recovered", { mode: 0o600 });
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			expect(() => resolveLocalUrlToPath("local://recovered.txt", options)).toThrow(
				"local:// legacy migration must complete before path resolution",
			);
			await expect(fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).rejects.toThrow();
			await initializeLocalRoot(options);
			expect(await fs.readFile(path.join(localRoot, "recovered.txt"), "utf8")).toBe("recovered");
			expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("verified\n");
			await expect(fs.lstat(ready)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			temporaryDirectory.mockRestore();
		}
	});
});

it("recovers retained completed staging instead of accepting an existing absent marker", async () => {
	const sessionId = `staging-absent-${crypto.randomUUID()}`;
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const temporaryRoot = path.join(sandbox, "tmp");
		await fs.mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
		const options = {
			getAgentDir: () => agentDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};
		const localRoot = resolveLocalRoot(options);
		const scratchParent = path.dirname(localRoot);
		await fs.mkdir(scratchParent, { recursive: true, mode: 0o700 });
		await fs.chmod(scratchParent, 0o700);
		await fs.mkdir(localRoot, { mode: 0o700 });
		await fs.writeFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "absent\n", { mode: 0o600 });
		const stagingName = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const ready = path.join(scratchParent, `.gjc-local-migration-${stagingName}-artifacts.ready`);
		await fs.mkdir(ready, { mode: 0o700 });
		await fs.writeFile(path.join(ready, "recovered.txt"), "recovered", { mode: 0o600 });
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await initializeLocalRoot(options);
			expect(await fs.readFile(path.join(localRoot, "recovered.txt"), "utf8")).toBe("recovered");
			expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("verified\n");
			await expect(fs.lstat(ready)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			temporaryDirectory.mockRestore();
		}
	});
});

it("migrates opaque managed legacy topology, retires exactly once, and verifies the marker", async () => {
	const sessionId = `managed-${crypto.randomUUID()}`;
	const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
	let captures = 0;
	let retired = 0;
	await withLocalRoot(sessionId, async localRoot => {
		LocalProtocolHandler.setOverride({
			getSessionId: () => sessionId,
			getManagedLegacyLocalMigrationSource: () => ({
				hasLegacySourceSync: () => true,
				capture: async () => {
					captures++;
					return {
						snapshot,
						entries: [
							{ relativePath: "", kind: "directory" },
							{ relativePath: "nested", kind: "directory" },
							{ relativePath: "empty", kind: "directory" },
							{
								relativePath: "nested/legacy.json",
								kind: "file",
								bytes: Buffer.from('{"legacy":true}'),
								sha256: "600bfa81b1561fa6281505a8630327ec94da208976f36c142c781b0b46a95725",
							},
						],
					};
				},
				retire: expected => {
					expect(expected).toBe(snapshot);
					retired++;
				},
			}),
		});
		await initializeLocalRoot(LocalProtocolHandler.resolveOptions()!);
		expect(await fs.readFile(path.join(localRoot, "nested", "legacy.json"), "utf8")).toBe('{"legacy":true}');
		expect((await fs.lstat(path.join(localRoot, "empty"))).isDirectory()).toBe(true);
		expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("verified\n");
		await initializeLocalRoot(LocalProtocolHandler.resolveOptions()!);
		expect({ captures, retired }).toEqual({ captures: 1, retired: 1 });
	});
});

it("coalesces concurrent managed migration for the same local root", async () => {
	const sessionId = `managed-concurrent-${crypto.randomUUID()}`;
	let captures = 0;
	let retired = 0;
	await withLocalRoot(sessionId, async localRoot => {
		const captureStarted = Promise.withResolvers<void>();
		const releaseCapture = Promise.withResolvers<void>();
		const options = {
			getSessionId: () => sessionId,
			getManagedLegacyLocalMigrationSource: () => ({
				hasLegacySourceSync: () => true,
				capture: async () => {
					captures++;
					captureStarted.resolve();
					await releaseCapture.promise;
					return null;
				},
				retire: () => retired++,
			}),
		};
		const first = initializeLocalRoot(options);
		await captureStarted.promise;
		const second = initializeLocalRoot(options);
		expect(captures).toBe(1);
		releaseCapture.resolve();
		await expect(Promise.all([first, second])).resolves.toEqual([localRoot, localRoot]);
		expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("absent\n");
		expect({ captures, retired }).toEqual({ captures: 1, retired: 0 });
	});
});

it("keeps a sorted managed partial install recoverable after a destination conflict", async () => {
	const sessionId = `managed-collision-${crypto.randomUUID()}`;
	const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
	let retired = 0;
	await withLocalRoot(sessionId, async localRoot => {
		await fs.writeFile(path.join(localRoot, "02-second"), "existing");
		const options = {
			getSessionId: () => sessionId,
			getManagedLegacyLocalMigrationSource: () => ({
				hasLegacySourceSync: () => true,
				capture: async () => ({
					snapshot,
					entries: [
						{ relativePath: "", kind: "directory" as const },
						{
							relativePath: "01-first",
							kind: "file" as const,
							bytes: Buffer.from("first"),
							sha256: "a7937b64b8caa58f03721bb6bacf5c78cb235febe0e70b1b84cd99541461a08e",
						},
						{
							relativePath: "02-second",
							kind: "file" as const,
							bytes: Buffer.from("second"),
							sha256: "16367aacb67a4a017c8da8ab95682ccb390863780f7114dda0a0e0c55644c7c4",
						},
					],
				}),
				retire: () => retired++,
			}),
		};
		await expect(initializeLocalRoot(options)).rejects.toThrow("destination is ambiguous");
		expect(await fs.readFile(path.join(localRoot, "01-first"), "utf8")).toBe("first");
		expect(await fs.readFile(path.join(localRoot, "02-second"), "utf8")).toBe("existing");
		expect(retired).toBe(0);
		await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
			code: "ENOENT",
		});

		await fs.rm(path.join(localRoot, "02-second"));
		await initializeLocalRoot(options);
		expect(await fs.readFile(path.join(localRoot, "01-first"), "utf8")).toBe("first");
		expect(await fs.readFile(path.join(localRoot, "02-second"), "utf8")).toBe("second");
		expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("verified\n");
		expect(retired).toBe(1);
	});
});

it("makes migrated managed files and namespace durable before retiring the legacy source", async () => {
	const sessionId = `managed-durable-${crypto.randomUUID()}`;
	const payload = Buffer.from("durable legacy payload");
	const sha256 = createHash("sha256").update(payload).digest("hex");
	const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
	const observed = trackFileSyncs();
	let retired = 0;
	try {
		await withLocalRoot(sessionId, async localRoot => {
			const destinationDir = path.join(localRoot, "nested");
			const destinationFile = path.join(destinationDir, "payload.txt");
			const options = {
				getSessionId: () => sessionId,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => true,
					capture: async () => ({
						snapshot,
						entries: [
							{ relativePath: "", kind: "directory" as const },
							{ relativePath: "nested", kind: "directory" as const },
							{ relativePath: "nested/payload.txt", kind: "file" as const, bytes: payload, sha256 },
						],
					}),
					retire: () => {
						expect(observed.syncs).toContain(destinationFile);
						expect(observed.syncs).toContain(destinationDir);
						expect(observed.syncs).toContain(path.resolve(localRoot));
						expect(observed.syncs).toContain(path.dirname(path.resolve(localRoot)));
						retired++;
					},
				}),
			};
			await initializeLocalRoot(options);
			expect(await fs.readFile(destinationFile)).toEqual(payload);
			expect(retired).toBe(1);
		});
	} finally {
		observed.restore();
	}
});

it("syncs migrated artifact destinations before retiring the legacy tree", async () => {
	await withTempDir(async sandbox => {
		const sessionId = `artifacts-durable-${crypto.randomUUID()}`;
		const artifactsDir = path.join(sandbox, "artifacts");
		const legacyRoot = path.join(artifactsDir, "local");
		const legacyFile = path.join(legacyRoot, "nested", "payload.txt");
		const payload = Buffer.from("artifact legacy payload");
		await fs.mkdir(path.dirname(legacyFile), { recursive: true });
		await fs.writeFile(legacyFile, payload);
		let destinationFile = "";
		let destinationDir = "";
		let sourcePresentAtDestinationSync: boolean | undefined;
		const observed = trackFileSyncs({
			onSync: target => {
				if (target === destinationFile) sourcePresentAtDestinationSync = nodeFs.existsSync(legacyFile);
			},
		});
		try {
			await withLocalRoot(sessionId, async localRoot => {
				destinationDir = path.join(localRoot, "nested");
				destinationFile = path.join(destinationDir, "payload.txt");
				await initializeLocalRoot(localOptions(sessionId, artifactsDir));
				expect(await fs.readFile(destinationFile)).toEqual(payload);
				expect(observed.syncs).toContain(destinationFile);
				expect(observed.syncs).toContain(destinationDir);
				expect(observed.syncs).toContain(path.resolve(localRoot));
				expect(sourcePresentAtDestinationSync).toBe(true);
				await expect(fs.lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
			});
		} finally {
			observed.restore();
		}
	});
});

it("syncs newly created destination ancestor directories before retiring the legacy source", async () => {
	if (process.platform === "win32") return;
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "missing", "profile", "agent");
		const scratchParent = getLocalRootsDir(agentDir);
		const sessionId = `ancestor-durable-${crypto.randomUUID()}`;
		const localRoot = path.join(scratchParent, sessionId);
		const payload = Buffer.from("ancestor durable payload");
		const sha256 = createHash("sha256").update(payload).digest("hex");
		const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
		const observed = trackFileSyncs();
		let retired = 0;
		let syncedAtRetire: string[] = [];
		try {
			const options = {
				getAgentDir: () => agentDir,
				getSessionId: () => sessionId,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => true,
					capture: async () => ({
						snapshot,
						entries: [
							{ relativePath: "", kind: "directory" as const },
							{ relativePath: "payload.txt", kind: "file" as const, bytes: payload, sha256 },
						],
					}),
					retire: () => {
						syncedAtRetire = [...observed.syncs];
						retired++;
					},
				}),
			};
			await initializeLocalRoot(options);
			const expectedContainers = [
				sandbox,
				path.join(sandbox, "missing"),
				path.join(sandbox, "missing", "profile"),
				agentDir,
				scratchParent,
				localRoot,
			];
			expect(retired).toBe(1);
			for (const expected of expectedContainers) expect(syncedAtRetire).toContain(expected);
			expect(await fs.readFile(path.join(localRoot, "payload.txt"))).toEqual(payload);
		} finally {
			observed.restore();
		}
	});
});

it("refuses to retire the legacy source when a created destination ancestor sync fails", async () => {
	if (process.platform === "win32") return;
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "missing", "agent");
		const scratchParent = getLocalRootsDir(agentDir);
		const sessionId = `ancestor-durable-failure-${crypto.randomUUID()}`;
		const localRoot = path.join(scratchParent, sessionId);
		const payload = Buffer.from("ancestor failure payload");
		const sha256 = createHash("sha256").update(payload).digest("hex");
		const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
		const failingContainer = agentDir;
		const observed = trackFileSyncs({ failSync: target => target === failingContainer });
		let retired = 0;
		try {
			const options = {
				getAgentDir: () => agentDir,
				getSessionId: () => sessionId,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => true,
					capture: async () => ({
						snapshot,
						entries: [
							{ relativePath: "", kind: "directory" as const },
							{ relativePath: "payload.txt", kind: "file" as const, bytes: payload, sha256 },
						],
					}),
					retire: () => retired++,
				}),
			};
			await expect(initializeLocalRoot(options)).rejects.toMatchObject({ code: "EIO" });
		} finally {
			observed.restore();
		}
		expect(await fs.readFile(path.join(localRoot, "payload.txt"))).toEqual(payload);
		expect(retired).toBe(0);
		await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
});

it("refuses to retire the legacy source when destination durability sync fails", async () => {
	const sessionId = `managed-durable-failure-${crypto.randomUUID()}`;
	const payload = Buffer.from("durable failure payload");
	const sha256 = createHash("sha256").update(payload).digest("hex");
	const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
	let retired = 0;
	await withLocalRoot(sessionId, async localRoot => {
		const destinationFile = path.join(localRoot, "payload.txt");
		const observed = trackFileSyncs({ failSync: target => target === destinationFile });
		try {
			const options = {
				getSessionId: () => sessionId,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => true,
					capture: async () => ({
						snapshot,
						entries: [
							{ relativePath: "", kind: "directory" as const },
							{ relativePath: "payload.txt", kind: "file" as const, bytes: payload, sha256 },
						],
					}),
					retire: () => retired++,
				}),
			};
			await expect(initializeLocalRoot(options)).rejects.toMatchObject({ code: "EIO" });
		} finally {
			observed.restore();
		}
		expect(await fs.readFile(destinationFile)).toEqual(payload);
		expect(retired).toBe(0);
		await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	});
});

it("does not replace a concurrent destination during legacy publication", async () => {
	for (const sourceKind of ["managed", "artifacts"] as const) {
		await withTempDir(async sandbox => {
			const sessionId = `publish-race-${sourceKind}-${crypto.randomUUID()}`;
			const artifactsDir = path.join(sandbox, "artifacts");
			const legacyPayload = Buffer.from("legacy content");
			const destinationContent = "concurrent content";
			const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
			let retired = 0;
			if (sourceKind === "artifacts") {
				await fs.mkdir(path.join(artifactsDir, "local"), { recursive: true });
				await fs.writeFile(path.join(artifactsDir, "local", "payload.txt"), legacyPayload);
			}

			await withLocalRoot(sessionId, async localRoot => {
				const destination = path.join(localRoot, "payload.txt");
				const options =
					sourceKind === "managed"
						? {
								getSessionId: () => sessionId,
								getManagedLegacyLocalMigrationSource: () => ({
									hasLegacySourceSync: () => true,
									capture: async () => ({
										snapshot,
										entries: [
											{ relativePath: "", kind: "directory" as const },
											{
												relativePath: "payload.txt",
												kind: "file" as const,
												bytes: legacyPayload,
												sha256: createHash("sha256").update(legacyPayload).digest("hex"),
											},
										],
									}),
									retire: () => retired++,
								}),
							}
						: localOptions(sessionId, artifactsDir);
				const lstat = fs.lstat.bind(fs);
				let raced = false;
				const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (
					target: nodeFs.PathLike,
					options?: nodeFs.StatOptions,
				) => {
					if (!raced && path.resolve(String(target)) === destination) {
						raced = true;
						await fs.writeFile(destination, destinationContent, { flag: "wx" });
						throw Object.assign(new Error("simulated destination race"), { code: "ENOENT" });
					}
					return await lstat(target, options);
				}) as unknown as typeof fs.lstat);
				try {
					await expect(initializeLocalRoot(options)).rejects.toThrow("destination is ambiguous");
				} finally {
					lstatSpy.mockRestore();
				}

				expect(raced).toBe(true);
				expect(await fs.readFile(destination, "utf8")).toBe(destinationContent);
				expect(retired).toBe(0);
				await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
					code: "ENOENT",
				});
				if (sourceKind === "artifacts") {
					expect(await fs.readFile(path.join(artifactsDir, "local", "payload.txt"))).toEqual(legacyPayload);
				}
			});
		});
	}
});

it("resumes an interrupted managed migration from its retained source", async () => {
	const sessionId = `managed-interrupted-${crypto.randomUUID()}`;
	const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
	let retired = 0;
	await withLocalRoot(sessionId, async localRoot => {
		const options = {
			getSessionId: () => sessionId,
			getManagedLegacyLocalMigrationSource: () => ({
				hasLegacySourceSync: () => true,
				capture: async () => ({
					snapshot,
					entries: [
						{ relativePath: "", kind: "directory" as const },
						{
							relativePath: "01-first",
							kind: "file" as const,
							bytes: Buffer.from("first"),
							sha256: "a7937b64b8caa58f03721bb6bacf5c78cb235febe0e70b1b84cd99541461a08e",
						},
						{
							relativePath: "02-second",
							kind: "file" as const,
							bytes: Buffer.from("second"),
							sha256: "16367aacb67a4a017c8da8ab95682ccb390863780f7114dda0a0e0c55644c7c4",
						},
					],
				}),
				retire: () => retired++,
			}),
		};
		const lstat = fs.lstat.bind(fs);
		let interrupted = false;
		const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (
			target: nodeFs.PathLike,
			options?: nodeFs.StatOptions,
		) => {
			if (!interrupted && path.resolve(String(target)) === path.join(localRoot, "02-second")) {
				interrupted = true;
				throw new Error("simulated migration interruption");
			}
			return await lstat(target, options);
		}) as unknown as typeof fs.lstat);
		try {
			await expect(initializeLocalRoot(options)).rejects.toThrow("simulated migration interruption");
		} finally {
			lstatSpy.mockRestore();
		}

		expect(await fs.readFile(path.join(localRoot, "01-first"), "utf8")).toBe("first");
		await expect(fs.lstat(path.join(localRoot, "02-second"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(retired).toBe(0);
		const stagingName = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const interruptedStaging = path.join(path.dirname(localRoot), `.gjc-local-migration-${stagingName}-artifacts`);
		await fs.mkdir(interruptedStaging, { mode: 0o700 });
		await fs.writeFile(path.join(interruptedStaging, "02-second"), "second", { mode: 0o600 });

		await initializeLocalRoot(options);
		expect(await fs.readFile(path.join(localRoot, "01-first"), "utf8")).toBe("first");
		expect(await fs.readFile(path.join(localRoot, "02-second"), "utf8")).toBe("second");
		expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("verified\n");
		expect(retired).toBe(1);
		await expect(fs.lstat(interruptedStaging)).rejects.toMatchObject({ code: "ENOENT" });
	});
});

it("fails closed for real managed payloads above the 64 MiB safe size without writing a marker or retiring the source", async () => {
	const sessionId = `managed-oversize-${crypto.randomUUID()}`;
	const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
	let retired = 0;
	// Production sums entry.bytes.byteLength before install; use a real byteLength without
	// allocating a full 64 MiB+ buffer into the process heap.
	const oversizeBytes = { byteLength: 64 * 1024 * 1024 + 1 } as Buffer;
	await withLocalRoot(sessionId, async localRoot => {
		const options = {
			getSessionId: () => sessionId,
			getManagedLegacyLocalMigrationSource: () => ({
				hasLegacySourceSync: () => true,
				capture: async () => ({
					snapshot,
					entries: [
						{ relativePath: "", kind: "directory" as const },
						{
							relativePath: "huge.bin",
							kind: "file" as const,
							bytes: oversizeBytes,
							sha256: "deadbeef",
						},
					],
				}),
				retire: () => retired++,
			}),
		};
		await expect(initializeLocalRoot(options)).rejects.toThrow("exceeds the safe size limit");
		await expect(fs.lstat(path.join(localRoot, "huge.bin"))).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(retired).toBe(0);
	});
});

it("rejects migration manifests above the recovery size limit before persisting staging", async () => {
	const sessionId = `managed-manifest-oversize-${crypto.randomUUID()}`;
	const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
	let retired = 0;
	// Many tiny files serialize into a manifest larger than startup recovery reads.
	const empty = Buffer.alloc(0);
	const emptySha256 = createHash("sha256").update(empty).digest("hex");
	const longSegment = "a".repeat(900);
	const entries = Array.from({ length: 20_000 }, (_, index) => ({
		relativePath: `${longSegment}/${index}`,
		kind: "file" as const,
		bytes: empty,
		sha256: emptySha256,
	}));
	await withLocalRoot(sessionId, async localRoot => {
		const options = {
			getSessionId: () => sessionId,
			getManagedLegacyLocalMigrationSource: () => ({
				hasLegacySourceSync: () => true,
				capture: async () => ({
					snapshot,
					entries: [{ relativePath: "", kind: "directory" as const }, ...entries],
				}),
				retire: () => retired++,
			}),
		};
		await expect(initializeLocalRoot(options)).rejects.toThrow("manifest exceeds the safe size limit");
		const stagingName = createHash("sha256").update(path.resolve(localRoot)).digest("hex").slice(0, 20);
		const staging = path.join(path.dirname(localRoot), `.gjc-local-migration-${stagingName}-artifacts`);
		await expect(fs.lstat(staging)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.lstat(`${staging}.manifest`)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(retired).toBe(0);
	});
});

it("migrates oversized pre-persistence managed roots by streaming instead of buffering them", async () => {
	const sessionId = `managed-legacy-oversize-${crypto.randomUUID()}`;
	await withTempDir(async sandbox => {
		const temporaryRoot = path.join(sandbox, "tmp");
		const legacyParent = path.join(temporaryRoot, "gjc-local");
		const legacyRoot = path.join(legacyParent, sessionId);
		const payload = path.join(legacyRoot, "oversized.bin");
		const payloadSize = 64 * 1024 * 1024 + 1;
		await fs.mkdir(legacyRoot, { recursive: true, mode: 0o700 });
		await fs.chmod(legacyParent, 0o700);
		await fs.writeFile(payload, "", { mode: 0o600 });
		await fs.truncate(payload, payloadSize);
		const payloadHandle = await fs.open(payload, "r+");
		try {
			await payloadHandle.write(Buffer.from("tail"), 0, 4, payloadSize - 4);
		} finally {
			await payloadHandle.close();
		}
		const temporaryDirectory = vi.spyOn(os, "tmpdir").mockReturnValue(temporaryRoot);
		try {
			await withLocalRoot(sessionId, async localRoot => {
				const options = { getSessionId: () => sessionId, isManagedDestination: () => true };
				await initializeLocalRoot(options);
				const migrated = path.join(localRoot, "oversized.bin");
				expect((await fs.stat(migrated)).size).toBe(payloadSize);
				const migratedHandle = await fs.open(migrated, "r");
				const tail = Buffer.alloc(4);
				try {
					const { bytesRead } = await migratedHandle.read(tail, 0, 4, payloadSize - 4);
					expect(bytesRead).toBe(4);
				} finally {
					await migratedHandle.close();
				}
				expect(tail.toString()).toBe("tail");
				expect(["verified\n", "cleanup_pending\n"]).toContain(
					await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8"),
				);
				await expect(fs.lstat(payload)).rejects.toMatchObject({ code: "ENOENT" });
			});
		} finally {
			temporaryDirectory.mockRestore();
		}
	});
});

it("rejects oversized artifact-local files before buffering them", async () => {
	const sessionId = `artifacts-legacy-oversize-${crypto.randomUUID()}`;
	await withTempDir(async artifactsDir => {
		const legacyRoot = path.join(artifactsDir, "local");
		const payload = path.join(legacyRoot, "oversized.bin");
		await fs.mkdir(legacyRoot, { recursive: true });
		await fs.writeFile(payload, "");
		await fs.truncate(payload, 64 * 1024 * 1024 + 1);
		await withLocalRoot(sessionId, async localRoot => {
			const options = {
				getArtifactsDir: () => artifactsDir,
				getSessionId: () => sessionId,
				isManagedDestination: () => true,
			};
			const realOpen = fs.open.bind(fs);
			const openedPayloads: string[] = [];
			const open = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
				if (path.resolve(String(target)) === path.resolve(payload)) openedPayloads.push(String(target));
				return realOpen(target, flags, mode);
			});
			try {
				await expect(initializeLocalRoot(options)).rejects.toThrow("exceeds the safe size limit");
				expect(openedPayloads).toEqual([]);
				await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
					code: "ENOENT",
				});
			} finally {
				open.mockRestore();
			}
		});
	});
});

it("migrates nested artifacts with forward-slash path separators in manifest", async () => {
	// Regression test for issue P1: Windows migration can retire nested artifacts that were never copied.
	// The fix ensures legacyContentForTop uses '/' instead of path.sep when filtering manifest entries,
	// since manifest paths are stored with forward slashes.
	await withTempDir(async sandbox => {
		const agentDir = path.join(sandbox, "agent");
		const artifactsDir = path.join(sandbox, "artifacts");
		const sessionId = `nested-artifacts-${crypto.randomUUID()}`;
		const localRoot = path.join(agentDir, "local", sessionId);

		// Create artifacts with nested directory structure
		const artifactsLocalRoot = path.join(artifactsDir, "local");
		const nestedDir = path.join(artifactsLocalRoot, "handoffs");
		await fs.mkdir(nestedDir, { recursive: true, mode: 0o700 });

		// Create multiple nested files
		await fs.writeFile(path.join(nestedDir, "file1.json"), JSON.stringify({ data: 1 }), { mode: 0o600 });
		await fs.writeFile(path.join(nestedDir, "file2.json"), JSON.stringify({ data: 2 }), { mode: 0o600 });

		// Create deeply nested structure
		const deepDir = path.join(nestedDir, "deep", "nested", "path");
		await fs.mkdir(deepDir, { recursive: true, mode: 0o700 });
		await fs.writeFile(path.join(deepDir, "deep-file.json"), JSON.stringify({ deep: true }), { mode: 0o600 });

		const options = {
			getAgentDir: () => agentDir,
			getArtifactsDir: () => artifactsDir,
			getSessionId: () => sessionId,
			isManagedDestination: () => true,
		};

		await initializeLocalRoot(options);

		// Verify all nested files were migrated
		const migratedHandoffs = path.join(localRoot, "handoffs");
		const migratedDeep = path.join(migratedHandoffs, "deep", "nested", "path");

		expect(await fs.readFile(path.join(migratedHandoffs, "file1.json"), "utf8")).toBe(JSON.stringify({ data: 1 }));
		expect(await fs.readFile(path.join(migratedHandoffs, "file2.json"), "utf8")).toBe(JSON.stringify({ data: 2 }));
		expect(await fs.readFile(path.join(migratedDeep, "deep-file.json"), "utf8")).toBe(JSON.stringify({ deep: true }));

		// Verify source was retired
		await expect(fs.lstat(artifactsLocalRoot)).rejects.toMatchObject({ code: "ENOENT" });

		// Verify migration marker is set
		const markerValue = await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8");
		expect(["verified\n", "cleanup_pending\n"]).toContain(markerValue);
	});
});

it.skipIf(process.platform === "win32")(
	"leaves unrelated temporary roots untouched when TMPDIR changes without writing a global locator",
	async () => {
		// An unknown previous TMPDIR is not migration authority: never guess standard locations.
		await withTempDir(async sandbox => {
			const agentDir = path.join(sandbox, "agent");
			const sessionId = `tmpdir-fallback-${crypto.randomUUID()}`;

			// Create legacy managed root in /tmp (a standard location)
			const tmpManagedRoot = path.join("/tmp", "gjc-local", sessionId);
			await fs.mkdir(tmpManagedRoot, { recursive: true, mode: 0o700 });
			await fs.writeFile(path.join(tmpManagedRoot, "legacy-data.json"), JSON.stringify({ legacy: true }), {
				mode: 0o600,
			});

			try {
				const options = {
					getAgentDir: () => agentDir,
					getSessionId: () => sessionId,
					isManagedDestination: () => true,
				};

				// Mock os.tmpdir() to return a different directory
				// This simulates TMPDIR changing between releases
				const nonStandardTmpDir = path.join(sandbox, "custom-tmp");
				await fs.mkdir(nonStandardTmpDir, { mode: 0o700 });
				const tmpdirMock = vi.spyOn(os, "tmpdir").mockReturnValue(nonStandardTmpDir);
				try {
					// Initialize only from the configured temporary location.
					await initializeLocalRoot(options);
				} finally {
					tmpdirMock.mockRestore();
				}

				const localRoot = resolveLocalRoot(options);

				// Preserve unknown legacy data instead of claiming and retiring it.
				expect(await fs.readFile(path.join(tmpManagedRoot, "legacy-data.json"), "utf8")).toBe(
					JSON.stringify({ legacy: true }),
				);
				await expect(fs.lstat(path.join(localRoot, "legacy-data.json"))).rejects.toMatchObject({ code: "ENOENT" });
				await expect(fs.lstat(path.join(agentDir, "local", ".gjc-local-tmpdir-record"))).rejects.toMatchObject({
					code: "ENOENT",
				});
				const restored = vi.spyOn(os, "tmpdir").mockReturnValue("/tmp");
				try {
					await initializeLocalRoot(options);
					expect(await Bun.file(resolveLocalUrlToPath("local://legacy-data.json", options)).json()).toEqual({
						legacy: true,
					});
					const marker = await Bun.file(path.join(localRoot, ".gjc-local-legacy-migrated-v1")).text();
					expect(["verified\n", "cleanup_pending\n"]).toContain(marker);
				} finally {
					restored.mockRestore();
				}
			} finally {
				// Cleanup
				await fs.rm(tmpManagedRoot, { recursive: true, force: true });
			}
		});
	},
);

describe("LocalProtocolHandler", () => {
	beforeEach(() => {
		LocalProtocolHandler.resetOverrideForTests();
		AgentRegistry.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
	});

	afterEach(() => {
		LocalProtocolHandler.resetOverrideForTests();
		AgentRegistry.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
	});

	it("prefers explicit owned mappings over a live main registry session", () => {
		AgentRegistry.global().register({
			id: "main",
			displayName: "main",
			kind: "main",
			status: "running",
			session: {
				getSessionAgentDir: () => "/registry-agent",
				sessionManager: {
					getArtifactsDir: () => "/registry-artifacts",
					getSessionId: () => "registry-session",
				},
			} as unknown as AgentSession,
		});
		const owned = { getArtifactsDir: () => "/owned-artifacts", getSessionId: () => "owned-session" };
		const dispose = LocalProtocolHandler.installOverride(owned);

		expect(LocalProtocolHandler.resolveOptions()).toBe(owned);

		dispose();
		const fallback = LocalProtocolHandler.resolveOptions();
		expect(fallback?.getAgentDir?.()).toBe("/registry-agent");
		expect(fallback?.getArtifactsDir?.()).toBe("/registry-artifacts");
		expect(fallback?.getSessionId?.()).toBe("registry-session");
	});

	it("uses only live main registry sessions as the fallback", () => {
		const session = {
			getSessionAgentDir: () => "/registry-agent",
			sessionManager: {
				getArtifactsDir: () => "/registry-artifacts",
				getSessionId: () => "registry-session",
			},
		} as unknown as AgentSession;
		const resolveForStatus = (status: "idle" | "completed" | "aborted") => {
			AgentRegistry.resetGlobalForTests();
			AgentRegistry.global().register({
				id: "main",
				displayName: "main",
				kind: "main",
				status,
				session,
			});
			return LocalProtocolHandler.resolveOptions();
		};

		const idle = resolveForStatus("idle");
		expect(idle?.getAgentDir?.()).toBe("/registry-agent");
		expect(idle?.getArtifactsDir?.()).toBe("/registry-artifacts");
		expect(idle?.getSessionId?.()).toBe("registry-session");
		expect(resolveForStatus("completed")).toBeUndefined();
		expect(resolveForStatus("aborted")).toBeUndefined();
	});

	it("keeps the newest owned mapping live until its exact disposer runs", () => {
		const first = { getArtifactsDir: () => "/first", getSessionId: () => "first" };
		const second = { getArtifactsDir: () => "/second", getSessionId: () => "second" };
		const third = { getArtifactsDir: () => "/third", getSessionId: () => "third" };
		const disposeFirst = LocalProtocolHandler.installOverride(first);
		const disposeSecond = LocalProtocolHandler.installOverride(second);
		const disposeThird = LocalProtocolHandler.installOverride(third);

		expect(LocalProtocolHandler.resolveOptions()).toBe(third);
		disposeSecond();
		expect(LocalProtocolHandler.resolveOptions()).toBe(third);
		disposeSecond();
		expect(LocalProtocolHandler.resolveOptions()).toBe(third);
		disposeThird();
		expect(LocalProtocolHandler.resolveOptions()).toBe(first);
		disposeFirst();
		expect(LocalProtocolHandler.resolveOptions()).toBeUndefined();
		disposeFirst();
		expect(LocalProtocolHandler.resolveOptions()).toBeUndefined();
	});

	it("reset clears direct and owned overrides", () => {
		const owned = { getArtifactsDir: () => "/owned", getSessionId: () => "owned" };
		LocalProtocolHandler.installOverride(owned);
		LocalProtocolHandler.setOverride({ getArtifactsDir: () => "/direct", getSessionId: () => "direct" });

		LocalProtocolHandler.resetOverrideForTests();

		expect(LocalProtocolHandler.resolveOptions()).toBeUndefined();
	});

	it("migrates verified legacy artifacts/local content into external scratch exactly once", async () => {
		await withTempDir(async artifactsDir => {
			const sessionId = `external-${path.basename(artifactsDir)}`;
			await fs.mkdir(path.join(artifactsDir, "local"), { recursive: true });

			await Bun.write(path.join(artifactsDir, "local", "legacy.json"), '{"legacy":true}');

			await withLocalRoot(sessionId, async localRoot => {
				await Bun.write(path.join(localRoot, "handoff.json"), '{"ok":true}');
				LocalProtocolHandler.setOverride(localOptions(sessionId, artifactsDir));
				const resource = await InternalUrlRouter.instance().resolve("local://");

				expect(localRoot).toBe(path.join(getLocalRootsDir(), sessionId));
				expect(resource.sourcePath).toBe(await fs.realpath(localRoot));
				expect(resource.content).toContain("handoff.json");
				expect(resource.content).toContain("legacy.json");
				expect(resource.sourcePath?.startsWith(`${path.resolve(artifactsDir)}${path.sep}`)).toBe(false);
				await expect(fs.lstat(path.join(artifactsDir, "local"))).rejects.toMatchObject({ code: "ENOENT" });
				expect((await InternalUrlRouter.instance().resolve("local://legacy.json")).content).toBe('{"legacy":true}');
				expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe(
					"cleanup_pending\n",
				);
			});
		});
	});

	it("migrates through a benign ancestor symlink while retaining a canonical migration authority", async () => {
		if (process.platform === "win32") return;
		await withTempDir(async tempDir => {
			const canonicalParent = path.join(tempDir, "canonical");
			const artifactsDir = path.join(canonicalParent, "artifacts");
			const aliasedArtifactsDir = path.join(tempDir, "alias", "artifacts");
			const sessionId = `legacy-ancestor-symlink-${path.basename(tempDir)}`;
			await fs.mkdir(path.join(artifactsDir, "local"), { recursive: true });
			await fs.symlink(canonicalParent, path.join(tempDir, "alias"));
			await Bun.write(path.join(artifactsDir, "local", "legacy.json"), '{"legacy":true}');
			await withLocalRoot(sessionId, async localRoot => {
				LocalProtocolHandler.setOverride(localOptions(sessionId, aliasedArtifactsDir));
				await initializeLocalRoot(LocalProtocolHandler.resolveOptions()!);
				expect(await fs.readFile(path.join(localRoot, "legacy.json"), "utf8")).toBe('{"legacy":true}');
				await expect(fs.lstat(path.join(artifactsDir, "local"))).rejects.toMatchObject({ code: "ENOENT" });
				expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe(
					"cleanup_pending\n",
				);
			});
		});
	});

	it("aborts legacy migration when the canonical root changes at manifest capture", async () => {
		if (process.platform === "win32") return;
		await withTempDir(async tempDir => {
			const canonicalParent = path.join(tempDir, "canonical");
			const canonicalArtifactsDir = path.join(canonicalParent, "artifacts");
			const artifactsDir = path.join(tempDir, "alias", "artifacts");
			const sessionId = `legacy-capture-swap-${path.basename(tempDir)}`;
			const legacy = path.join(artifactsDir, "local");
			const displacedLegacy = path.join(artifactsDir, "displaced-local");
			await fs.mkdir(canonicalArtifactsDir, { recursive: true });
			await fs.symlink(canonicalParent, path.join(tempDir, "alias"));
			await fs.mkdir(legacy, { recursive: true });
			await Bun.write(path.join(legacy, "legacy.json"), '{"legacy":true}');
			const legacyRootPaths = new Set([path.resolve(legacy), await fs.realpath(legacy)]);
			await withLocalRoot(sessionId, async localRoot => {
				const lstat = fs.lstat.bind(fs);
				let rootSnapshots = 0;
				const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (
					target: nodeFs.PathLike,
					options?: nodeFs.StatOptions,
				) => {
					if (legacyRootPaths.has(path.resolve(String(target))) && ++rootSnapshots === 3) {
						await fs.rename(legacy, displacedLegacy);
						await fs.mkdir(legacy);
						await Bun.write(path.join(legacy, "replacement.json"), '{"replacement":true}');
					}
					return lstat(target, options);
				}) as unknown as typeof fs.lstat);
				try {
					LocalProtocolHandler.setOverride(localOptions(sessionId, artifactsDir));
					await expect(initializeLocalRoot(LocalProtocolHandler.resolveOptions()!)).rejects.toThrow(
						"Legacy local:// migration source changed during capture",
					);
				} finally {
					lstatSpy.mockRestore();
				}

				expect(await fs.readFile(path.join(legacy, "replacement.json"), "utf8")).toBe('{"replacement":true}');
				expect(await fs.readFile(path.join(displacedLegacy, "legacy.json"), "utf8")).toBe('{"legacy":true}');
				await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
					code: "ENOENT",
				});
				await expect(fs.lstat(path.join(localRoot, "legacy.json"))).rejects.toMatchObject({ code: "ENOENT" });
			});
		});
	});

	it("fails closed when artifacts/local itself is a symlink during legacy migration", async () => {
		if (process.platform === "win32") return;
		await withTempDir(async artifactsDir => {
			const sessionId = `legacy-root-symlink-${path.basename(artifactsDir)}`;
			const legacySource = path.join(artifactsDir, "legacy-source");
			const legacy = path.join(artifactsDir, "local");
			await fs.mkdir(legacySource, { recursive: true });
			await Bun.write(path.join(legacySource, "legacy.json"), '{"legacy":true}');
			await fs.symlink(legacySource, legacy);
			await withLocalRoot(sessionId, async localRoot => {
				LocalProtocolHandler.setOverride(localOptions(sessionId, artifactsDir));
				await expect(InternalUrlRouter.instance().resolve("local://")).rejects.toThrow(
					"Unsafe legacy local:// migration source",
				);
				expect((await fs.lstat(legacy)).isSymbolicLink()).toBe(true);
				await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
					code: "ENOENT",
				});
			});
		});
	});

	it("fails closed when legacy local migration contains a symlink", async () => {
		if (process.platform === "win32") return;
		await withTempDir(async artifactsDir => {
			const sessionId = `legacy-symlink-${path.basename(artifactsDir)}`;
			const legacy = path.join(artifactsDir, "local");
			await fs.mkdir(legacy, { recursive: true });
			await fs.symlink(path.join(artifactsDir, "outside"), path.join(legacy, "linked"));
			LocalProtocolHandler.setOverride(localOptions(sessionId, artifactsDir));
			await expect(InternalUrlRouter.instance().resolve("local://")).rejects.toThrow(
				"Unsafe legacy local:// migration source",
			);
		});
	});

	it("isolates local roots by session identity", async () => {
		await withTempDir(async tempDir => {
			const sessionA = `session-a-${path.basename(tempDir)}`;
			const sessionB = `session-b-${path.basename(tempDir)}`;
			await withLocalRoot(sessionA, async rootA => {
				await withLocalRoot(sessionB, async rootB => {
					await Bun.write(path.join(rootA, "trace.txt"), "trace");
					expect(rootA).not.toBe(rootB);

					LocalProtocolHandler.setOverride(localOptions(sessionA, path.join(tempDir, "artifacts-a")));
					expect((await InternalUrlRouter.instance().resolve("local://trace.txt")).content).toBe("trace");

					LocalProtocolHandler.setOverride(localOptions(sessionB, path.join(tempDir, "artifacts-b")));
					const listing = await InternalUrlRouter.instance().resolve("local://");
					expect(listing.content).toContain("(empty)");
				});
			});
		});
	});

	it("component-encodes listing hrefs and follows delimiter and literal-percent siblings", async () => {
		await withTempDir(async tempDir => {
			const sessionId = `encoded-listing-${path.basename(tempDir)}`;
			await withLocalRoot(sessionId, async localRoot => {
				await Bun.write(path.join(localRoot, "report%3Araw.txt"), "literal-percent");
				await Bun.write(path.join(localRoot, "report:raw.txt"), "colon-sibling");
				await Bun.write(path.join(localRoot, "report).txt"), "root-delimiter");
				await fs.mkdir(path.join(localRoot, "batch(1)"));
				await Bun.write(path.join(localRoot, "batch(1)", "report).txt"), "nested-delimiter");
				await Bun.write(path.join(localRoot, "report](other.txt"), "root-label-delimiter");
				await fs.mkdir(path.join(localRoot, "batch[1]"));
				await Bun.write(path.join(localRoot, "batch[1]", "report](other.txt"), "nested-label-delimiter");
				LocalProtocolHandler.setOverride(localOptions(sessionId, path.join(tempDir, "artifacts")));
				const router = InternalUrlRouter.instance();
				const listing = await router.resolve("local://");
				expect(listing.content).toContain(
					"Keep files you reuse across turns here or in the project tree, not in /tmp",
				);
				expect(listing.content).toContain("[report%3Araw.txt](local://report%253Araw.txt)");
				expect(listing.content).toContain("[report:raw.txt](local://report%3Araw.txt)");
				expect(listing.content).toContain("[report).txt](local://report%29.txt)");
				expect(listing.content).toContain("[batch(1)/report).txt](local://batch%281%29/report%29.txt)");
				expect(listing.content).toContain("[report\\](other.txt](local://report%5D%28other.txt)");
				expect(listing.content).toContain(
					"[batch\\[1\\]/report\\](other.txt](local://batch%5B1%5D/report%5D%28other.txt)",
				);
				expect((await router.resolve("local://report%253Araw.txt")).content).toBe("literal-percent");
				expect((await router.resolve("local://report%3Araw.txt")).content).toBe("colon-sibling");
				expect((await router.resolve("local://report%29.txt")).content).toBe("root-delimiter");
				expect((await router.resolve("local://batch%281%29/report%29.txt")).content).toBe("nested-delimiter");
				expect((await router.resolve("local://report%5D%28other.txt")).content).toBe("root-label-delimiter");
				expect((await router.resolve("local://batch%5B1%5D/report%5D%28other.txt")).content).toBe(
					"nested-label-delimiter",
				);
				expect((await router.resolve("LOCAL://report%5D%28other.txt")).content).toBe("root-label-delimiter");
				await expect(router.resolve("local://report%2Graw.txt")).rejects.toThrow(
					"Invalid URL encoding in local:// path",
				);
			});
		});
	});

	it.skipIf(process.platform === "win32")(
		"keeps CR and LF filenames on one listing bullet and follows exact hrefs",
		async () => {
			await withTempDir(async tempDir => {
				const sessionId = `multiline-listing-${path.basename(tempDir)}`;
				await withLocalRoot(sessionId, async localRoot => {
					await Bun.write(path.join(localRoot, "line\nbreak.txt"), "line-feed");
					await fs.mkdir(path.join(localRoot, "batch\rname"));
					await Bun.write(path.join(localRoot, "batch\rname", "report\nraw.txt"), "nested-controls");
					LocalProtocolHandler.setOverride(localOptions(sessionId, path.join(tempDir, "artifacts")));
					const router = InternalUrlRouter.instance();
					const listing = await router.resolve("local://");
					const bullets = listing.content.split("\n").filter(line => line.startsWith("- ["));
					expect(bullets).toHaveLength(2);
					expect(bullets).toContain("- [line\\nbreak.txt](local://line%0Abreak.txt)");
					expect(bullets).toContain("- [batch\\rname/report\\nraw.txt](local://batch%0Dname/report%0Araw.txt)");
					expect((await router.resolve("local://line%0Abreak.txt")).content).toBe("line-feed");
					expect((await router.resolve("local://batch%0Dname/report%0Araw.txt")).content).toBe("nested-controls");
				});
			});
		},
	);

	it("blocks path traversal attempts", async () => {
		await withTempDir(async tempDir => {
			const sessionId = `session-c-${path.basename(tempDir)}`;
			await withLocalRoot(sessionId, async () => {
				LocalProtocolHandler.setOverride(localOptions(sessionId, path.join(tempDir, "artifacts")));
				const router = InternalUrlRouter.instance();
				await expect(router.resolve("local://../secret.txt")).rejects.toThrow(
					"Path traversal (..) is not allowed in local:// URLs",
				);
				await expect(router.resolve("local://%2E%2E/secret.txt")).rejects.toThrow(
					"Path traversal (..) is not allowed in local:// URLs",
				);
			});
		});
	});

	it("preserves literal percent escapes in the authority while decoding only the pathname", async () => {
		await withTempDir(async tempDir => {
			const sessionId = `percent-authority-${path.basename(tempDir)}`;
			await withLocalRoot(sessionId, async localRoot => {
				const literalPercent = path.join(localRoot, "report%3Araw.txt");
				const decodedSibling = path.join(localRoot, "report:raw.txt");
				await fs.writeFile(literalPercent, "literal");
				await fs.writeFile(decodedSibling, "decoded");
				const options = localOptions(sessionId, path.join(tempDir, "artifacts"));

				expect(resolveLocalUrlToPath("local://report%253Araw.txt", options)).toBe(literalPercent);
				expect(resolveLocalUrlToPath("local://report:raw.txt", options)).toBe(decodedSibling);
			});
		});
	});

	it("rejects malformed pathname escapes without decoding the authority again", async () => {
		await withTempDir(async tempDir => {
			const sessionId = `percent-malformed-${path.basename(tempDir)}`;
			await withLocalRoot(sessionId, async () => {
				const options = localOptions(sessionId, path.join(tempDir, "artifacts"));
				expect(() => resolveLocalUrlToPath("local://report%253Araw.txt/%ZZ", options)).toThrow(
					"Invalid URL encoding in local:// path",
				);
			});
		});
	});

	it("resolves a stable external path before initialization", async () => {
		const sessionId = `session/fallback-${crypto.randomUUID()}`;
		const options = {
			getSessionId: () => sessionId,
			getArtifactsDir: () => null,
		};
		const root = resolveLocalRoot(options);
		const safeSessionId = sessionId.replaceAll("/", "_");
		try {
			expect(root).toBe(path.join(getLocalRootsDir(), safeSessionId));
			expect(resolveLocalUrlToPath("local://memo.txt", options)).toBe(path.join(root, "memo.txt"));
			await initializeLocalRoot(options);
			expect(resolveLocalUrlToPath("local://memo.txt", options)).toBe(path.join(root, "memo.txt"));
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("resolves against a cleanup_pending root the async gate already settled", async () => {
		// The async gate treats `cleanup_pending` as settled: entries are installed and
		// content-verified, only legacy-source retirement is outstanding. The sync
		// resolver used to reject that same marker as unsafe, so a session whose
		// migration ended in `cleanup_pending` failed closed on every local:// read.
		await withTempDir(async artifactsDir => {
			const sessionId = `cleanup-pending-sync-${path.basename(artifactsDir)}`;
			await withLocalRoot(sessionId, async localRoot => {
				await Bun.write(path.join(localRoot, "carried.json"), '{"carried":true}');
				await fs.writeFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "cleanup_pending\n", {
					mode: 0o600,
				});

				const options = localOptions(sessionId, artifactsDir);
				expect(resolveLocalUrlToPath("local://carried.json", options)).toBe(path.join(localRoot, "carried.json"));
				// Idempotent: a second resolution must not rewrite or reject the marker.
				expect(resolveLocalUrlToPath("local://", options)).toBe(localRoot);
				expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe(
					"cleanup_pending\n",
				);
			});
		});
	});

	it("still rejects an unrecognized migration marker value", async () => {
		await withTempDir(async artifactsDir => {
			const sessionId = `unsafe-marker-sync-${path.basename(artifactsDir)}`;
			await withLocalRoot(sessionId, async localRoot => {
				await fs.writeFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "definitely-not-a-state\n", {
					mode: 0o600,
				});
				expect(() => resolveLocalUrlToPath("local://memo.txt", localOptions(sessionId, artifactsDir))).toThrow(
					"Unsafe local:// migration marker",
				);
			});
		});
	});

	it("blocks symlink escapes outside local root", async () => {
		if (process.platform === "win32") return;

		await withTempDir(async tempDir => {
			const sessionId = `session-d-${path.basename(tempDir)}`;
			await withLocalRoot(sessionId, async localRoot => {
				const outsideDir = path.join(tempDir, "outside");
				await fs.mkdir(localRoot, { recursive: true });
				await fs.mkdir(outsideDir, { recursive: true });
				await Bun.write(path.join(outsideDir, "secret.txt"), "secret");
				await fs.symlink(outsideDir, path.join(localRoot, "linked"));

				LocalProtocolHandler.setOverride(localOptions(sessionId, path.join(tempDir, "artifacts")));
				await expect(InternalUrlRouter.instance().resolve("local://linked/secret.txt")).rejects.toThrow(
					"local:// URL escapes local root",
				);
			});
		});
	});

	it("rejects symlinked and colliding session roots", async () => {
		if (process.platform === "win32") return;

		await withTempDir(async tempDir => {
			const symlinkSession = `symlink-${path.basename(tempDir)}`;
			const collisionSession = `collision-${path.basename(tempDir)}`;
			const outsideDir = path.join(tempDir, "outside");
			await fs.mkdir(outsideDir, { recursive: true });

			await withLocalRoot(symlinkSession, async symlinkRoot => {
				await fs.rm(symlinkRoot, { recursive: true, force: true });

				await fs.symlink(outsideDir, symlinkRoot);
				LocalProtocolHandler.setOverride(localOptions(symlinkSession, path.join(tempDir, "artifacts")));
				await expect(InternalUrlRouter.instance().resolve("local://")).rejects.toThrow("Unsafe local:// root");
			});

			await withLocalRoot(collisionSession, async collisionRoot => {
				await fs.rm(collisionRoot, { recursive: true, force: true });
				await fs.writeFile(collisionRoot, "not a directory");
				LocalProtocolHandler.setOverride(localOptions(collisionSession, path.join(tempDir, "artifacts")));
				await expect(InternalUrlRouter.instance().resolve("local://")).rejects.toThrow("Unsafe local:// root");
			});
		});
	});

	const posixOnly = process.platform === "win32";

	it.skipIf(posixOnly)("refuses a pre-created group-writable managed local root", async () => {
		const sessionId = `group-writable-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o720);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			expect(() => resolveLocalUrlToPath("local://note.txt", options)).toThrow("Unsafe local:// root");
			await expect(initializeLocalRoot(options)).rejects.toThrow("Unsafe local:// root");
			await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
				code: "ENOENT",
			});
		});
	});

	it.skipIf(posixOnly)("refuses a managed local root whose inode changes after init", async () => {
		const sessionId = `inode-swap-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o700);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			await initializeLocalRoot(options);
			const before = await fs.stat(localRoot);
			const parked = `${localRoot}-parked`;
			await fs.rename(localRoot, parked);
			try {
				await fs.mkdir(localRoot, { mode: 0o700 });
				await fs.chmod(localRoot, 0o700);
				expect((await fs.stat(localRoot)).ino).not.toBe(before.ino);
				await expect(initializeLocalRoot(options)).rejects.toThrow("Unsafe local:// root");
				expect(() => resolveLocalUrlToPath("local://note.txt", options)).toThrow("Unsafe local:// root");
				await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
					code: "ENOENT",
				});
			} finally {
				await fs.rm(parked, { recursive: true, force: true });
			}
		});
	});

	it.skipIf(posixOnly)("adopts a managed root another initializer recreated with a settled marker", async () => {
		const sessionId = `recreated-${crypto.randomUUID()}`;
		const noteUrl = ["local", "//note.txt"].join(":");
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o700);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			await initializeLocalRoot(options);
			// The temp sweeper removes the root; a sibling gjc process for the same
			// session recreates it and settles the migration marker.
			await fs.rm(localRoot, { recursive: true, force: true });
			await fs.mkdir(localRoot, { mode: 0o700 });
			await fs.writeFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "absent\n", { mode: 0o600 });
			expect(resolveLocalUrlToPath(noteUrl, options)).toBe(path.join(localRoot, "note.txt"));
			expect(await initializeLocalRoot(options)).toBe(await fs.realpath(localRoot));
		});
	});

	it("refuses a recreated managed root on Windows without ACL validation", async () => {
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		if (!originalPlatform?.configurable) throw new Error("process.platform descriptor is not configurable");
		const sessionId = `recreated-windows-${crypto.randomUUID()}`;
		const noteUrl = ["local", "//note.txt"].join(":");
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o700);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			await initializeLocalRoot(options);
			const parked = `${localRoot}-parked`;
			const originalIdentity = await fs.lstat(localRoot);
			await fs.rename(localRoot, parked);
			try {
				await fs.mkdir(localRoot, { mode: 0o700 });
				expect((await fs.lstat(localRoot)).ino).not.toBe(originalIdentity.ino);
				const marker = path.join(localRoot, ".gjc-local-legacy-migrated-v1");
				await fs.writeFile(marker, "absent\n", { mode: 0o600 });
				Object.defineProperty(process, "platform", { ...originalPlatform, value: "win32" });
				try {
					expect(() => resolveLocalUrlToPath(noteUrl, options)).toThrow("Unsafe local:// root");
					await expect(initializeLocalRoot(options)).rejects.toThrow("Unsafe local:// root");
					expect(await fs.readFile(marker, "utf8")).toBe("absent\n");
				} finally {
					Object.defineProperty(process, "platform", originalPlatform);
				}
			} finally {
				await fs.rm(parked, { recursive: true, force: true });
			}
		});
	});

	it.skipIf(posixOnly)("still allows a managed root after its marker-only directory is removed", async () => {
		const sessionId = `marker-pruned-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o700);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			await initializeLocalRoot(options);
			expect(await fs.readdir(localRoot)).toEqual([".gjc-local-legacy-migrated-v1"]);
			const marker = path.join(localRoot, ".gjc-local-legacy-migrated-v1");
			await fs.rm(localRoot, { recursive: true });
			expect(await initializeLocalRoot(options)).toBe(await fs.realpath(localRoot));
			expect(await fs.readFile(marker, "utf8")).toBe("absent\n");
			expect(resolveLocalUrlToPath("local://note.txt", options)).toBe(path.join(localRoot, "note.txt"));
			LocalProtocolHandler.setOverride(options);
			const listed = await InternalUrlRouter.instance().resolve("local://");
			expect(listed.sourcePath).toBe(await fs.realpath(localRoot));
			await fs.rm(localRoot, { recursive: true });
			expect(resolveLocalUrlToPath("local://note.txt", options)).toBe(path.join(localRoot, "note.txt"));
		});
	});

	it.skipIf(posixOnly)("retries initialization after a marker write fails on a recreated root", async () => {
		const sessionId = `marker-retry-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o700);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			await initializeLocalRoot(options);
			await fs.rm(localRoot, { recursive: true });
			const markerPath = path.join(localRoot, ".gjc-local-legacy-migrated-v1");
			const originalWrite = fs.writeFile;
			let failedOnce = false;
			const writeSpy = vi.spyOn(fs, "writeFile").mockImplementation((async (file, data, writeOptions) => {
				if (
					!failedOnce &&
					path.dirname(String(file)) === path.dirname(localRoot) &&
					path.basename(String(file)).startsWith(".gjc-local-migration-marker-")
				) {
					failedOnce = true;
					// Simulate abrupt termination halfway through writing the marker bytes.
					await originalWrite(file, "abse", writeOptions);
					throw Object.assign(new Error("marker write failed"), { code: "EIO" });
				}
				return originalWrite(file, data as string, writeOptions);
			}) as typeof fs.writeFile);
			try {
				await expect(initializeLocalRoot(options)).rejects.toThrow("marker write failed");
			} finally {
				writeSpy.mockRestore();
			}
			// The half-written temp must not become the settled marker.
			await expect(fs.lstat(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await initializeLocalRoot(options)).toBe(await fs.realpath(localRoot));
			expect(await fs.readFile(markerPath, "utf8")).toBe("absent\n");
			expect(resolveLocalUrlToPath("local://note.txt", options)).toBe(path.join(localRoot, "note.txt"));
		});
	});

	it.skipIf(posixOnly)("refuses a managed local root swapped for a symlink after init", async () => {
		const sessionId = `symlink-swap-${crypto.randomUUID()}`;
		const localRoot = resolveLocalRoot({ getSessionId: () => sessionId, isManagedDestination: () => true });
		const parked = `${localRoot}-parked`;
		const landing = `${localRoot}-landing`;
		await fs.rm(localRoot, { recursive: true, force: true });
		await fs.rm(parked, { recursive: true, force: true });
		await fs.rm(landing, { recursive: true, force: true });
		await fs.mkdir(landing, { recursive: true });
		try {
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			await initializeLocalRoot(options);
			await fs.rename(localRoot, parked);
			await fs.symlink(landing, localRoot);
			expect(() => resolveLocalUrlToPath("local://note.txt", options)).toThrow("Unsafe local:// root");
			await expect(initializeLocalRoot(options)).rejects.toThrow("Unsafe local:// root");
			await expect(fs.lstat(path.join(landing, "note.txt"))).rejects.toMatchObject({ code: "ENOENT" });
			await expect(fs.lstat(path.join(landing, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
				code: "ENOENT",
			});
		} finally {
			await fs.rm(localRoot, { recursive: true, force: true });
			await fs.rm(parked, { recursive: true, force: true });
			await fs.rm(landing, { recursive: true, force: true });
		}
	});

	it.skipIf(posixOnly)("refuses a world-writable managed local parent", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "local-parent-"));
		const packageRoot = path.resolve(import.meta.dir, "../..");
		try {
			const proc = Bun.spawn(["bun", "-e", PARENT_WRITABLE_SCRIPT], {
				cwd: packageRoot,
				env: {
					...process.env,
					GJC_CODING_AGENT_DIR: path.join(tmp, "agent"),
					TMPDIR: tmp,
					TMP: tmp,
					TEMP: tmp,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			if (code !== 0) throw new Error(`parent check exited ${code}\n${stdout}\n${stderr}`);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it.skipIf(posixOnly)("refuses a managed local parent owned by another user", async () => {
		const sessionId = `foreign-parent-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o755);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			await withForeignOwnerStat(path.dirname(localRoot), async () => {
				expect(() => resolveLocalUrlToPath("local://note.txt", options)).toThrow("Unsafe local:// root");
				await expect(initializeLocalRoot(options)).rejects.toThrow("Unsafe local:// root");
			});
			await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
				code: "ENOENT",
			});
		});
	});

	it.skipIf(posixOnly)("refuses a managed session directory owned by another user", async () => {
		const sessionId = `foreign-root-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o755);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			await withForeignOwnerStat(localRoot, async () => {
				expect(() => resolveLocalUrlToPath("local://note.txt", options)).toThrow("Unsafe local:// root");
				await expect(initializeLocalRoot(options)).rejects.toThrow("Unsafe local:// root");
			});
			await expect(fs.lstat(path.join(localRoot, ".gjc-local-legacy-migrated-v1"))).rejects.toMatchObject({
				code: "ENOENT",
			});
		});
	});

	it.skipIf(posixOnly)("still allows a private 0700 managed local root", async () => {
		const sessionId = `owner-0700-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o700);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			expect(resolveLocalUrlToPath("local://ok.txt", options)).toBe(path.join(localRoot, "ok.txt"));
			expect(resolveLocalUrlToPath("local://ok.txt", options)).toBe(path.join(localRoot, "ok.txt"));
			const stat = await fs.lstat(localRoot);
			const uid = process.getuid?.();
			if (uid === undefined) throw new Error("posix uid is required");
			expect(stat.uid).toBe(uid);
			expect(stat.mode & 0o777).toBe(0o700);
			expect(await initializeLocalRoot(options)).toBe(await fs.realpath(localRoot));
			await fs.chmod(localRoot, 0o755);
			expect(resolveLocalUrlToPath("local://ok.txt", options)).toBe(path.join(localRoot, "ok.txt"));
		});
	});

	it("accepts a settled marker the sync resolver wrote while the async gate was capturing", async () => {
		const sessionId = `sync-wins-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			const marker = path.join(localRoot, ".gjc-local-legacy-migrated-v1");
			const options = {
				getSessionId: () => sessionId,
				isManagedDestination: () => true,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => false,
					capture: async () => {
						resolveLocalUrlToPath("local://note.txt", options);
						return null;
					},
					retire: () => {},
				}),
			};

			await initializeLocalRoot(options);
			expect(await fs.readFile(marker, "utf8")).toBe("absent\n");
		});
	});

	it("validates a marker that appears while the async gate is capturing with the no-follow reader", async () => {
		const sessionId = `sync-nonregular-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			const marker = path.join(localRoot, ".gjc-local-legacy-migrated-v1");
			const options = {
				getSessionId: () => sessionId,
				isManagedDestination: () => true,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => true,
					capture: async () => {
						await fs.mkdir(marker);
						return null;
					},
					retire: () => {},
				}),
			};

			await expect(initializeLocalRoot(options)).rejects.toThrow("Unsafe legacy local:// migration source");
		});
	});

	it("publishes sync absent markers atomically without stranding a partial write", async () => {
		const sessionId = `sync-marker-atomic-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			const marker = path.join(localRoot, ".gjc-local-legacy-migrated-v1");
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			const originalWriteSync = nodeFs.writeFileSync.bind(nodeFs);
			let failedOnce = false;
			let failedTemp: string | undefined;
			const writeSpy = vi.spyOn(nodeFs, "writeFileSync").mockImplementation(((
				file: nodeFs.PathOrFileDescriptor,
				data: string | NodeJS.ArrayBufferView,
				writeOptions?: nodeFs.WriteFileOptions,
			) => {
				if (
					!failedOnce &&
					path.dirname(String(file)) === path.dirname(localRoot) &&
					path.basename(String(file)).startsWith(".gjc-local-migration-marker-")
				) {
					failedOnce = true;
					failedTemp = String(file);
					originalWriteSync(file, "abse", writeOptions);
					throw Object.assign(new Error("sync marker write failed"), { code: "EIO" });
				}
				return originalWriteSync(file, data, writeOptions);
			}) as typeof nodeFs.writeFileSync);
			try {
				expect(() => resolveLocalUrlToPath("local://note.txt", options)).toThrow("sync marker write failed");
			} finally {
				writeSpy.mockRestore();
			}
			expect(failedTemp).toBeDefined();
			expect(path.dirname(failedTemp ?? "")).toBe(path.dirname(localRoot));
			await expect(fs.lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await fs.readdir(localRoot)).toEqual([]);
			expect(resolveLocalUrlToPath("local://note.txt", options)).toBe(path.join(localRoot, "note.txt"));
			expect(await fs.readFile(marker, "utf8")).toBe("absent\n");
		});
	});

	it("settles an absent marker on first sync resolution only when the managed legacy source reports its tree absent", async () => {
		const sessionId = `fresh-sync-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			let legacyPresent = true;
			let captures = 0;
			const options = {
				getSessionId: () => sessionId,
				isManagedDestination: () => true,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => legacyPresent,
					capture: async () => {
						captures++;
						return null;
					},
					retire: () => {},
				}),
			};
			const marker = path.join(localRoot, ".gjc-local-legacy-migrated-v1");

			expect(() => resolveLocalUrlToPath("local://note.txt", options)).toThrow(
				"local:// legacy migration must complete before path resolution",
			);
			await expect(fs.readFile(marker, "utf8")).rejects.toThrow();

			legacyPresent = false;
			expect(resolveLocalUrlToPath("local://note.txt", options)).toBe(path.join(localRoot, "note.txt"));
			expect(await fs.readFile(marker, "utf8")).toBe("absent\n");
			expect(captures).toBe(0);
		});
	});

	it("leaves no marker-less root behind when sync resolution waits on a pending legacy migration", async () => {
		const sessionId = `pending-no-root-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			await fs.rm(localRoot, { recursive: true, force: true });
			const options = {
				getSessionId: () => sessionId,
				isManagedDestination: () => true,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => true,
					capture: async () => null,
					retire: () => {},
				}),
			};

			expect(() => resolveLocalUrlToPath("local://note.txt", options)).toThrow(
				"local:// legacy migration must complete before path resolution",
			);
			// local-root GC prunes only marker-only roots, so a root created by a refused
			// resolution would persist forever.
			await expect(fs.lstat(localRoot)).rejects.toThrow();

			await initializeLocalRoot(options);
			expect(resolveLocalUrlToPath("local://note.txt", options)).toBe(path.join(localRoot, "note.txt"));
		});
	});

	it("re-creates a removed managed root once its legacy migration settled", async () => {
		const sessionId = `removed-root-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			let captures = 0;
			const options = {
				getSessionId: () => sessionId,
				isManagedDestination: () => true,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => true,
					capture: async () => {
						captures++;
						return null;
					},
					retire: () => {},
				}),
			};
			await initializeLocalRoot(options);
			await fs.rm(localRoot, { recursive: true, force: true });

			expect(resolveLocalUrlToPath("local://note.txt", options)).toBe(path.join(localRoot, "note.txt"));
			expect(resolveLocalUrlToPath("local://note.txt", options)).toBe(path.join(localRoot, "note.txt"));
			expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe("absent\n");
			if (process.platform !== "win32") expect((await fs.lstat(localRoot)).mode & 0o777).toBe(0o700);
			expect(await initializeLocalRoot(options)).toBe(await fs.realpath(localRoot));
			expect(captures).toBe(1);
		});
	});

	it("keeps refusing sync resolution of a removed root whose legacy source still awaits retirement", async () => {
		const sessionId = `removed-pending-${crypto.randomUUID()}`;
		const snapshot = { rootDev: "1", rootIno: "2", entries: [] } as never;
		await withLocalRoot(sessionId, async localRoot => {
			let captures = 0;
			const options = {
				getSessionId: () => sessionId,
				isManagedDestination: () => true,
				getManagedLegacyLocalMigrationSource: () => ({
					hasLegacySourceSync: () => true,
					capture: async () => {
						captures++;
						return {
							snapshot,
							entries: [
								{ relativePath: "", kind: "directory" as const },
								{
									relativePath: "legacy.json",
									kind: "file" as const,
									bytes: Buffer.from('{"legacy":true}'),
									sha256: "600bfa81b1561fa6281505a8630327ec94da208976f36c142c781b0b46a95725",
								},
							],
						};
					},
					retire: () => {
						throw new Error("cleanup_pending");
					},
				}),
			};
			await initializeLocalRoot(options);
			expect(await fs.readFile(path.join(localRoot, ".gjc-local-legacy-migrated-v1"), "utf8")).toBe(
				"cleanup_pending\n",
			);
			await fs.rm(localRoot, { recursive: true, force: true });

			// The legacy source still holds data the removed root lost; only the async gate can copy it back.
			expect(() => resolveLocalUrlToPath("local://legacy.json", options)).toThrow(
				"local:// legacy migration must complete before path resolution",
			);
			await initializeLocalRoot(options);
			expect(captures).toBe(2);
			expect(await fs.readFile(resolveLocalUrlToPath("local://legacy.json", options), "utf8")).toBe(
				'{"legacy":true}',
			);
		});
	});

	it.skipIf(posixOnly)("re-creates the managed parent after the whole local-root parent is removed", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "local-parent-removed-"));
		const packageRoot = path.resolve(import.meta.dir, "../..");
		try {
			const proc = Bun.spawn(["bun", "-e", PARENT_REMOVED_SCRIPT], {
				cwd: packageRoot,
				env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			if (code !== 0) throw new Error(`parent recovery exited ${code}\n${stdout}\n${stderr}`);
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it.skipIf(posixOnly)("still allows a mode 0755 managed session directory", async () => {
		const sessionId = `owner-0755-${crypto.randomUUID()}`;
		await withLocalRoot(sessionId, async localRoot => {
			await fs.chmod(localRoot, 0o755);
			const options = localOptions(sessionId, path.join(os.tmpdir(), `unused-artifacts-${sessionId}`));
			expect(resolveLocalUrlToPath("local://plain.txt", options)).toBe(path.join(localRoot, "plain.txt"));
			expect(resolveLocalUrlToPath("local://plain.txt", options)).toBe(path.join(localRoot, "plain.txt"));
			expect(await initializeLocalRoot(options)).toBe(await fs.realpath(localRoot));
		});
	});
});

const PARENT_REMOVED_SCRIPT = `
import { initializeLocalRoot, resolveLocalUrlToPath } from "./src/internal-urls/local-protocol.ts";
import { getLocalRootsDir } from "@gajae-code/utils";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const options = {
	getSessionId: () => "parent-removed",
	isManagedDestination: () => true,
	getManagedLegacyLocalMigrationSource: () => ({ hasLegacySourceSync: () => true, capture: async () => null, retire: () => {} }),
};
const root = path.join(getLocalRootsDir(), "parent-removed");
const sentinel = path.join(os.tmpdir(), "unrelated.txt");
await fs.writeFile(sentinel, "preserve temporary storage");
await initializeLocalRoot(options);
await fs.rm(path.dirname(root), { recursive: true, force: true });
try {
	await fs.lstat(root);
	throw new Error("managed root was not removed");
} catch (error) {
	if (error.code !== "ENOENT") throw error;
}
const resolved = resolveLocalUrlToPath("local://note.txt", options);
if (resolved !== path.join(root, "note.txt")) throw new Error("unexpected path " + resolved);
if (await fs.readFile(sentinel, "utf8") !== "preserve temporary storage") throw new Error("temporary storage changed");
const parentMode = (await fs.lstat(path.dirname(root))).mode & 0o777;
if (parentMode !== 0o700) throw new Error("parent mode " + parentMode.toString(8));
const marker = await fs.readFile(path.join(root, ".gjc-local-legacy-migrated-v1"), "utf8");
if (marker !== "absent\\n") throw new Error("marker " + JSON.stringify(marker));
`;

describe("local migration marker rename contention retries", () => {
	function isolatedManagedOptions(agentDir: string, sessionId: string) {
		return {
			getAgentDir: () => agentDir,
			getArtifactsDir: () => null,
			isManagedDestination: () => true,
			getSessionId: () => sessionId,
		};
	}

	function isMarkerTemp(sourcePath: string): boolean {
		return path.basename(sourcePath).startsWith(".gjc-local-migration-marker-");
	}

	function refusal(
		code: string,
		mutationState: "not_committed" | "committed" | "unknown" = "not_committed",
	): NativeNoReplaceResult {
		return {
			ok: false,
			code,
			mutationState,
			durabilityState: "not_attempted",
			reason: code,
			primitive: "windows_rename_noreplace",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "complete" },
		};
	}

	it("retries an uncommitted sharing_violation then publishes the async marker", async () => {
		await withTempDir(async agentDir => {
			const sessionId = `marker-contention-async-${crypto.randomUUID()}`;
			const options = isolatedManagedOptions(agentDir, sessionId);
			const originalRename = natives.renameNoReplacePathAsync;
			const attempts: string[] = [];
			const sleeps: number[] = [];
			const sleepSpy = vi.spyOn(Bun, "sleep").mockImplementation(async (ms: number | Date) => {
				sleeps.push(typeof ms === "number" ? ms : 0);
			});
			const renameSpy = vi.spyOn(natives, "renameNoReplacePathAsync").mockImplementation((async (
				sourcePath,
				destinationPath,
				captureIdentity,
				expectedSource,
			) => {
				if (isMarkerTemp(sourcePath)) {
					attempts.push(sourcePath);
					if (attempts.length <= 2) return refusal("sharing_violation");
				}
				return await originalRename(sourcePath, destinationPath, captureIdentity, expectedSource);
			}) as typeof natives.renameNoReplacePathAsync);
			try {
				await initializeLocalRoot(options);
			} finally {
				renameSpy.mockRestore();
				sleepSpy.mockRestore();
			}

			expect(attempts).toHaveLength(3);
			expect(sleeps).toHaveLength(2);
			const marker = path.join(resolveLocalRoot(options), ".gjc-local-legacy-migrated-v1");
			expect(await fs.readFile(marker, "utf8")).toBe("absent\n");
		});
	});

	it("retries an uncommitted access_denied then publishes the sync marker", async () => {
		await withTempDir(async agentDir => {
			const sessionId = `marker-contention-sync-${crypto.randomUUID()}`;
			const options = isolatedManagedOptions(agentDir, sessionId);
			const originalRename = natives.renameNoReplacePath;
			const attempts: string[] = [];
			const sleeps: number[] = [];
			const sleepSpy = vi.spyOn(Bun, "sleepSync").mockImplementation((ms?: number) => {
				sleeps.push(ms ?? 0);
			});
			const renameSpy = vi
				.spyOn(natives, "renameNoReplacePath")
				.mockImplementation((sourcePath, destinationPath) => {
					if (isMarkerTemp(sourcePath)) {
						attempts.push(sourcePath);
						if (attempts.length <= 2) return refusal("access_denied");
					}
					return originalRename(sourcePath, destinationPath);
				});
			try {
				expect(resolveLocalUrlToPath("local://memo.txt", options)).toBe(
					path.join(resolveLocalRoot(options), "memo.txt"),
				);
			} finally {
				renameSpy.mockRestore();
				sleepSpy.mockRestore();
			}

			expect(attempts).toHaveLength(3);
			expect(sleeps).toHaveLength(2);
			const marker = path.join(resolveLocalRoot(options), ".gjc-local-legacy-migrated-v1");
			expect(await fs.readFile(marker, "utf8")).toBe("absent\n");
		});
	});

	it("bounds async retries and fails once contention persists", async () => {
		await withTempDir(async agentDir => {
			const sessionId = `marker-exhausted-async-${crypto.randomUUID()}`;
			const options = isolatedManagedOptions(agentDir, sessionId);
			const originalRename = natives.renameNoReplacePathAsync;
			const attempts: string[] = [];
			const sleeps: number[] = [];
			const sleepSpy = vi.spyOn(Bun, "sleep").mockImplementation(async (ms: number | Date) => {
				sleeps.push(typeof ms === "number" ? ms : 0);
			});
			const renameSpy = vi.spyOn(natives, "renameNoReplacePathAsync").mockImplementation((async (
				sourcePath,
				destinationPath,
				captureIdentity,
				expectedSource,
			) => {
				if (isMarkerTemp(sourcePath)) {
					attempts.push(sourcePath);
					return refusal("sharing_violation");
				}
				return await originalRename(sourcePath, destinationPath, captureIdentity, expectedSource);
			}) as typeof natives.renameNoReplacePathAsync);
			try {
				await expect(initializeLocalRoot(options)).rejects.toThrow(
					"Unsafe local:// migration marker: sharing_violation",
				);
			} finally {
				renameSpy.mockRestore();
				sleepSpy.mockRestore();
			}

			expect(attempts).toHaveLength(6);
			expect(sleeps).toHaveLength(5);
			expect(sleeps.reduce((total, delay) => total + delay, 0)).toBeLessThanOrEqual(4_000);
		});
	});

	it("bounds sync retries and fails once contention persists", async () => {
		await withTempDir(async agentDir => {
			const sessionId = `marker-exhausted-sync-${crypto.randomUUID()}`;
			const options = isolatedManagedOptions(agentDir, sessionId);
			const originalRename = natives.renameNoReplacePath;
			const attempts: string[] = [];
			const sleeps: number[] = [];
			const sleepSpy = vi.spyOn(Bun, "sleepSync").mockImplementation((ms?: number) => {
				sleeps.push(ms ?? 0);
			});
			const renameSpy = vi
				.spyOn(natives, "renameNoReplacePath")
				.mockImplementation((sourcePath, destinationPath) => {
					if (isMarkerTemp(sourcePath)) {
						attempts.push(sourcePath);
						return refusal("access_denied");
					}
					return originalRename(sourcePath, destinationPath);
				});
			try {
				expect(() => resolveLocalUrlToPath("local://memo.txt", options)).toThrow(
					"Unsafe local:// migration marker: access_denied",
				);
			} finally {
				renameSpy.mockRestore();
				sleepSpy.mockRestore();
			}

			expect(attempts).toHaveLength(6);
			expect(sleeps).toHaveLength(5);
			expect(sleeps.reduce((total, delay) => total + delay, 0)).toBeLessThanOrEqual(4_000);
		});
	});

	it("fails async markers immediately on non-contention or post-mutation refusals", async () => {
		await withTempDir(async agentDir => {
			const cases = [
				{ code: "io_failure", mutationState: "not_committed" as const },
				{ code: "sharing_violation", mutationState: "unknown" as const },
			];
			for (const testCase of cases) {
				const sessionId = `marker-terminal-async-${crypto.randomUUID()}`;
				const options = isolatedManagedOptions(agentDir, sessionId);
				const originalRename = natives.renameNoReplacePathAsync;
				const attempts: string[] = [];
				const sleepSpy = vi.spyOn(Bun, "sleep").mockImplementation(async () => {});
				const renameSpy = vi.spyOn(natives, "renameNoReplacePathAsync").mockImplementation((async (
					sourcePath,
					destinationPath,
					captureIdentity,
					expectedSource,
				) => {
					if (isMarkerTemp(sourcePath)) {
						attempts.push(sourcePath);
						return refusal(testCase.code, testCase.mutationState);
					}
					return await originalRename(sourcePath, destinationPath, captureIdentity, expectedSource);
				}) as typeof natives.renameNoReplacePathAsync);
				try {
					await expect(initializeLocalRoot(options)).rejects.toThrow(
						`Unsafe local:// migration marker: ${testCase.code}`,
					);
				} finally {
					renameSpy.mockRestore();
					sleepSpy.mockRestore();
				}
				expect(attempts).toHaveLength(1);
			}
		});
	});

	it("fails sync markers immediately on non-contention or post-mutation refusals", async () => {
		await withTempDir(async agentDir => {
			const cases = [
				{ code: "io_failure", mutationState: "not_committed" as const },
				{ code: "sharing_violation", mutationState: "unknown" as const },
			];
			for (const testCase of cases) {
				const sessionId = `marker-terminal-sync-${crypto.randomUUID()}`;
				const options = isolatedManagedOptions(agentDir, sessionId);
				const originalRename = natives.renameNoReplacePath;
				const attempts: string[] = [];
				const sleepSpy = vi.spyOn(Bun, "sleepSync").mockImplementation(() => {});
				const renameSpy = vi
					.spyOn(natives, "renameNoReplacePath")
					.mockImplementation((sourcePath, destinationPath) => {
						if (isMarkerTemp(sourcePath)) {
							attempts.push(sourcePath);
							return refusal(testCase.code, testCase.mutationState);
						}
						return originalRename(sourcePath, destinationPath);
					});
				try {
					expect(() => resolveLocalUrlToPath("local://memo.txt", options)).toThrow(
						`Unsafe local:// migration marker: ${testCase.code}`,
					);
				} finally {
					renameSpy.mockRestore();
					sleepSpy.mockRestore();
				}
				expect(attempts).toHaveLength(1);
			}
		});
	});
});

const PARENT_WRITABLE_SCRIPT = `
import { LocalProtocolHandler, resolveLocalUrlToPath } from "./src/internal-urls/local-protocol.ts";
import { getLocalRootsDir } from "@gajae-code/utils";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const sessionId = "parent-open";
const root = path.join(getLocalRootsDir(), sessionId);
const parent = path.dirname(root);
await fs.mkdir(parent, { recursive: true });
await fs.chmod(parent, 0o777);
await fs.mkdir(root, { mode: 0o700 });
LocalProtocolHandler.resetOverrideForTests();
try {
	resolveLocalUrlToPath("local://note.txt", {
		getSessionId: () => sessionId,
		isManagedDestination: () => true,
	});
	console.log("ACCEPTED");
	process.exit(2);
} catch (error) {
	if (String(error).includes("Unsafe local:// root")) process.exit(0);
	console.error(error);
	process.exit(3);
}
`;
