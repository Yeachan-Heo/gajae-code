import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { captureManagedDirectoryIdentity, matchManagedDirectoryIdentity } from "../src/sdk/session-readonly/inspection";
import { ManagedSessionScopeTestHooks, resolveManagedScope } from "../src/sdk/session-readonly/scope";
import { prepareManagedSessionScopeForWriteSync } from "../src/session/internal/managed-session-scope";
import { ManagedSessionStorageTestHooks } from "../src/session/internal/managed-session-storage";

const temporaryDirectories: string[] = [];
const VOLUME_A = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
const VOLUME_B = "\\\\?\\Volume{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}";

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
	ManagedSessionScopeTestHooks.platform = undefined;
	ManagedSessionScopeTestHooks.resolveDirectoryIdentity = undefined;
	ManagedSessionStorageTestHooks.forcePathBacked = undefined;
	vi.restoreAllMocks();
});

function preparedScope() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-scope-volume-home-"));
	temporaryDirectories.push(home);
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-scope-volume-cwd-"));
	temporaryDirectories.push(cwd);
	const agentDir = path.join(home, "agent");
	const sessionsRoot = path.join(agentDir, "sessions");
	fs.mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
	if (resolved.kind !== "resolved") throw new Error(`resolve failed: ${resolved.code}`);
	expect(prepareManagedSessionScopeForWriteSync(resolved.scope).kind).toBe("resolved");
	return resolved.scope;
}

function moveScopeDirectory(directoryPath: string, shift: { dev?: bigint; ino?: bigint }) {
	const lstatSync = fs.lstatSync;
	vi.spyOn(fs, "lstatSync").mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
		const stat = lstatSync(target, options) as fs.BigIntStats;
		if (path.resolve(String(target)) !== path.resolve(directoryPath) || typeof stat.dev !== "bigint") return stat;
		return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
			dev: stat.dev + (shift.dev ?? 0n),
			ino: stat.ino + (shift.ino ?? 0n),
		});
	}) as typeof fs.lstatSync);
}

function directoryStat(dev: bigint, ino: bigint): fs.BigIntStats {
	return {
		dev,
		ino,
		isDirectory: () => true,
		isSymbolicLink: () => false,
	} as unknown as fs.BigIntStats;
}

const FILE_ID_A = "0123456789abcdef0123456789abcdef";
const FILE_ID_B = "fedcba9876543210fedcba9876543210";

const resolveVolume =
	(canonicalPath: string, dev = 1n, ino = 42n) =>
	() => ({
		ok: true as const,
		platform: "win32" as const,
		canonicalPath,
		dev: dev.toString(),
		ino: ino.toString(),
	});

const resolveVolumeIdentity =
	(
		canonicalPath: string,
		options: {
			readonly dev?: bigint;
			readonly ino?: bigint;
			readonly fileId?: string;
			readonly fileSystem?: string;
		} = {},
	) =>
	() => ({
		ok: true as const,
		platform: "win32" as const,
		canonicalPath,
		dev: (options.dev ?? 1n).toString(),
		ino: (options.ino ?? 42n).toString(),
		...(options.fileId === undefined ? {} : { fileId: options.fileId }),
		...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
	});

// The stable Windows volume GUID survives a volume-serial renumbering. Only a
// matching volume GUID plus the same full file ID may adopt the renumbered dev.
describe("Windows managed directory volume identity", () => {
	it("captures the stable volume GUID and normalizes signed Windows device ids", () => {
		const stat = directoryStat(BigInt.asIntN(32, 0xf1234567n), 42n);
		const identity = captureManagedDirectoryIdentity(
			"C:\\sessions",
			stat,
			"win32",
			resolveVolume(`${VOLUME_A}\\sessions`, 0xf1234567n, 42n),
		);
		expect(identity).toEqual({ dev: 0xf1234567n, ino: 42n, volumeGuid: VOLUME_A.toLowerCase() });
	});

	it("refuses a Windows native observation that differs from the prechecked stat", () => {
		expect(() =>
			captureManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(1n, 42n),
				"win32",
				resolveVolume(`${VOLUME_A}\\sessions`, 2n, 42n),
			),
		).toThrow("Managed directory identity changed during capture");
		expect(() =>
			captureManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(1n, 42n),
				"win32",
				resolveVolume(`${VOLUME_A}\\sessions`, 1n, 43n),
			),
		).toThrow("Managed directory identity changed during capture");
	});

	it("accepts a dev-only renumbering when the stable volume identity matches", () => {
		const identity = captureManagedDirectoryIdentity(
			"C:\\sessions",
			directoryStat(1n, 42n),
			"win32",
			resolveVolume(`${VOLUME_A}\\sessions`),
		);
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(2n, 42n),
				identity,
				"win32",
				resolveVolume(`${VOLUME_A}\\sessions`, 2n, 42n),
			),
		).toBe("volume_renumbered");
	});

	it("refuses a same-inode dev mismatch when the stable volume identity differs or is unavailable", () => {
		const identity = captureManagedDirectoryIdentity(
			"C:\\sessions",
			directoryStat(1n, 42n),
			"win32",
			resolveVolume(`${VOLUME_A}\\sessions`),
		);
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(2n, 42n),
				identity,
				"win32",
				resolveVolume(`${VOLUME_B}\\sessions`, 2n, 42n),
			),
		).toBe("volume_changed");
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(2n, 42n),
				{ dev: 1n, ino: 42n },
				"win32",
				resolveVolume(`${VOLUME_A}\\sessions`),
			),
		).toBe("volume_changed");
	});

	it("captures and compares the full Windows file identifier across a serial renumbering", () => {
		const identity = captureManagedDirectoryIdentity(
			"C:\\sessions",
			directoryStat(1n, 42n),
			"win32",
			resolveVolumeIdentity(`${VOLUME_A}\\sessions`, { fileId: FILE_ID_A }),
		);
		expect(identity).toEqual({ dev: 1n, ino: 42n, fileId: FILE_ID_A, volumeGuid: VOLUME_A.toLowerCase() });
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(2n, 42n),
				identity,
				"win32",
				resolveVolumeIdentity(`${VOLUME_A}\\sessions`, { dev: 2n, fileId: FILE_ID_A }),
			),
		).toBe("volume_renumbered");
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(2n, 42n),
				identity,
				"win32",
				resolveVolumeIdentity(`${VOLUME_A}\\sessions`, { dev: 2n, fileId: FILE_ID_B }),
			),
		).toBe("changed");
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(2n, 42n),
				identity,
				"win32",
				resolveVolumeIdentity(`${VOLUME_A}\\sessions`, { dev: 2n }),
			),
		).toBe("volume_changed");
	});

	it("fails closed on ReFS when the full file identifier cannot be established", () => {
		expect(() =>
			captureManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(1n, 42n),
				"win32",
				resolveVolumeIdentity(`${VOLUME_A}\\sessions`, { fileSystem: "ReFS" }),
			),
		).toThrow("Managed directory identity unavailable on ReFS");

		const legacyWithGuid = { dev: 1n, ino: 42n, volumeGuid: VOLUME_A.toLowerCase() };
		const legacyWithoutGuid = { dev: 1n, ino: 42n };
		const refsObservation = (dev: bigint) =>
			resolveVolumeIdentity(`${VOLUME_A}\\sessions`, { dev, fileId: FILE_ID_A, fileSystem: "ReFS" });
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(2n, 42n),
				legacyWithGuid,
				"win32",
				refsObservation(2n),
			),
		).toBe("volume_changed");
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(1n, 42n),
				legacyWithGuid,
				"win32",
				refsObservation(1n),
			),
		).toBe("volume_changed");
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(1n, 42n),
				legacyWithoutGuid,
				"win32",
				refsObservation(1n),
			),
		).toBe("volume_changed");
	});

	it("keeps legacy non-ReFS identities working without a full file identifier", () => {
		const legacy = { dev: 1n, ino: 42n, volumeGuid: VOLUME_A.toLowerCase() };
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(1n, 42n),
				legacy,
				"win32",
				resolveVolumeIdentity(`${VOLUME_A}\\sessions`, { fileSystem: "NTFS", fileId: FILE_ID_A }),
			),
		).toBe("same");
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(2n, 42n),
				legacy,
				"win32",
				resolveVolumeIdentity(`${VOLUME_A}\\sessions`, { dev: 2n, fileSystem: "NTFS", fileId: FILE_ID_A }),
			),
		).toBe("volume_renumbered");
	});

	it("refuses equal dev and ino when the stable Windows volume identity differs", () => {
		const identity = captureManagedDirectoryIdentity(
			"C:\\sessions",
			directoryStat(1n, 42n),
			"win32",
			resolveVolume(`${VOLUME_A}\\sessions`),
		);
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(1n, 42n),
				identity,
				"win32",
				resolveVolume(`${VOLUME_B}\\sessions`, 1n, 42n),
			),
		).toBe("volume_changed");
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(1n, 42n),
				identity,
				"win32",
				resolveVolume(`${VOLUME_A}\\sessions`, 1n, 42n),
			),
		).toBe("same");
	});

	it("keeps the cross-platform refusal for a same-inode dev mismatch", () => {
		const stat = directoryStat(1n, 42n);
		const identity = captureManagedDirectoryIdentity("C:\\sessions", stat, "linux", resolveVolume(VOLUME_A));
		expect(identity.volumeGuid).toBeUndefined();
		expect(
			matchManagedDirectoryIdentity(
				"C:\\sessions",
				directoryStat(2n, 42n),
				identity,
				"linux",
				resolveVolume(VOLUME_A),
			),
		).toBe("volume_changed");
		expect(matchManagedDirectoryIdentity("C:\\sessions", directoryStat(2n, 420n), identity, "linux")).toBe("changed");
	});
});

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"managed scope Windows volume renumbering",
	() => {
		it("revalidates a same-inode dev change when the Windows volume identity still matches", () => {
			ManagedSessionScopeTestHooks.platform = "win32";
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = fs.lstatSync(pathname, { bigint: true });
				return {
					ok: true,
					platform: "win32",
					canonicalPath: `${VOLUME_A}\\sessions`,
					dev: stat.dev.toString(),
					ino: stat.ino.toString(),
				};
			};
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			const scope = preparedScope();
			moveScopeDirectory(scope.directoryPath, { dev: 1n });

			const result = prepareManagedSessionScopeForWriteSync(scope);
			expect(result.kind).toBe("resolved");
		});

		it("refuses equal dev and ino when the Windows volume identity moved", () => {
			ManagedSessionScopeTestHooks.platform = "win32";
			let canonicalPath = `${VOLUME_A}\\sessions`;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = fs.lstatSync(pathname, { bigint: true });
				return {
					ok: true,
					platform: "win32",
					canonicalPath,
					dev: stat.dev.toString(),
					ino: stat.ino.toString(),
				};
			};
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			const scope = preparedScope();
			canonicalPath = `${VOLUME_B}\\sessions`;

			const result = prepareManagedSessionScopeForWriteSync(scope);
			expect(result.kind).toBe("error");
			if (result.kind !== "error") return;
			expect(result.message).toBe("volume_identity_changed");
		});

		it("accepts a ReFS serial renumbering only when the full file identifier matches", () => {
			ManagedSessionScopeTestHooks.platform = "win32";
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = fs.lstatSync(pathname, { bigint: true });
				return {
					ok: true,
					platform: "win32",
					canonicalPath: `${VOLUME_A}\\sessions`,
					dev: stat.dev.toString(),
					ino: stat.ino.toString(),
					fileId: FILE_ID_A,
					fileSystem: "ReFS",
				};
			};
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			const scope = preparedScope();
			moveScopeDirectory(scope.directoryPath, { dev: 1n });

			const result = prepareManagedSessionScopeForWriteSync(scope);
			expect(result.kind).toBe("resolved");
		});

		it("refuses a ReFS serial renumbering with a colliding legacy file index", () => {
			ManagedSessionScopeTestHooks.platform = "win32";
			let fileId = FILE_ID_A;
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = fs.lstatSync(pathname, { bigint: true });
				return {
					ok: true,
					platform: "win32",
					canonicalPath: `${VOLUME_A}\\sessions`,
					dev: stat.dev.toString(),
					ino: stat.ino.toString(),
					fileId,
					fileSystem: "ReFS",
				};
			};
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			const scope = preparedScope();
			fileId = FILE_ID_B;
			moveScopeDirectory(scope.directoryPath, { dev: 1n });

			const result = prepareManagedSessionScopeForWriteSync(scope);
			expect(result.kind).toBe("error");
		});

		it("refuses the same-inode dev change when the Windows volume identity moved", () => {
			ManagedSessionScopeTestHooks.platform = "win32";
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = fs.lstatSync(pathname, { bigint: true });
				return {
					ok: true,
					platform: "win32",
					canonicalPath: `${VOLUME_A}\\sessions`,
					dev: stat.dev.toString(),
					ino: stat.ino.toString(),
				};
			};
			ManagedSessionStorageTestHooks.forcePathBacked = true;
			const scope = preparedScope();
			moveScopeDirectory(scope.directoryPath, { dev: 1n });
			ManagedSessionScopeTestHooks.resolveDirectoryIdentity = pathname => {
				const stat = fs.lstatSync(pathname, { bigint: true });
				return {
					ok: true,
					platform: "win32",
					canonicalPath: `${VOLUME_B}\\sessions`,
					dev: stat.dev.toString(),
					ino: stat.ino.toString(),
				};
			};

			const result = prepareManagedSessionScopeForWriteSync(scope);
			expect(result.kind).toBe("error");
			if (result.kind !== "error") return;
			expect(result.message).toBe("volume_identity_changed");
		});
	},
);

// A remount, drive-letter change or volume-serial change keeps the inode but
// moves `dev` (#6750). Off Windows the scope is still refused; the report must say why.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("managed scope volume identity", () => {
	it("names a same-inode directory on a different volume instead of a generic setup failure", () => {
		const scope = preparedScope();
		moveScopeDirectory(scope.directoryPath, { dev: 1n });

		const result = prepareManagedSessionScopeForWriteSync(scope);
		expect(result.kind).toBe("error");
		if (result.kind !== "error") return;
		expect(result.message).toBe("volume_identity_changed");
		expect(result.cause?.diagnostic).toBe("prepare:retained_identity");
	});

	it("keeps reporting a replaced directory as a setup failure", () => {
		const scope = preparedScope();
		moveScopeDirectory(scope.directoryPath, { ino: 1n });

		const result = prepareManagedSessionScopeForWriteSync(scope);
		expect(result.kind).toBe("error");
		if (result.kind !== "error") return;
		expect(result.message).toBe("Managed write protocol setup failed.");
	});
});
