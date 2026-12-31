import { dlopen, ptr } from "bun:ffi";
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import {
	applyOwnerOnlyPathSecurity,
	canonicalExistingDirectoryIdentity,
	createPinnedLockFile,
	directoryCaseSensitive,
	exactRemoveDirectoryTree,
	exactReplacePath,
	exactReplaceRetained,
	exactRestore,
	exactUnlink,
	exactUnlinkDirect,
	renameNoReplacePath,
	repairOwnerOnlyPathSecurityExpected,
	retainBrokerPublication,
	snapshotDirectoryTree,
	verifyOwnerOnlyPathSecurity,
	verifyOwnerOnlyPathSecurityExpected,
	windowsOrdinalCaseFold,
	windowsPayloadAbsentExpected,
} from "../native/index.js";

const temporaryDirectories: string[] = [];

function sha256(contents: string): string {
	return createHash("sha256").update(contents).digest("hex");
}

async function parentIdentity(pathname: string): Promise<{ parentDev: bigint; parentIno: bigint }> {
	const parent = await fs.stat(path.dirname(pathname), { bigint: true });
	return { parentDev: parent.dev, parentIno: parent.ino };
}

function expectRepairableOwnerOnlyMismatch(result: { ok: boolean; code?: string }): void {
	expect(result.ok).toBe(false);
	// Windows can assign a newly created object either to the token user SID or
	// to its enabled owner group. Both are fail-closed pre-repair states: the
	// former exposes an inherited DACL mismatch, while the latter is the more
	// specific owner mismatch that apply/repair subsequently corrects.
	if (!result.code) throw new Error("Missing fail-closed owner-only mismatch code");
	expect(["acl_verify_failed", "owner_mismatch"]).toContain(result.code);
}

async function runIcacls(...args: string[]): Promise<void> {
	const process = Bun.spawn(["icacls", ...args], { stdout: "pipe", stderr: "pipe" });
	const [exitCode, stderr] = await Promise.all([process.exited, new Response(process.stderr).text()]);
	if (exitCode !== 0) throw new Error(`icacls failed (${exitCode}): ${stderr}`);
}
function treeQuarantineName(entry: { relativePath: string; dev: string; ino: string }): string {
	const material = Buffer.concat([
		Buffer.from(entry.relativePath),
		Buffer.from([0]),
		Buffer.from(entry.dev),
		Buffer.from([0]),
		Buffer.from(entry.ino),
	]);
	return `.pi-tree-detached-${createHash("sha256").update(material).digest("hex")}`;
}

async function temporaryDirectory(): Promise<string> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-path-identity-windows-"));
	temporaryDirectories.push(directory);
	return directory;
}

afterEach(async () => {
	await Promise.all(
		temporaryDirectories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })),
	);
});

describe("directory case sensitivity API", () => {
	it.skipIf(process.platform === "win32")("returns unknown off Windows", () => {
		expect(directoryCaseSensitive(os.tmpdir())).toBeNull();
	});

	it.skipIf(process.platform === "win32")("preserves text off Windows", () => {
		expect(windowsOrdinalCaseFold("İ")).toBe("İ");
	});
});

describe.skipIf(process.platform === "win32")("Unix pinned lock custody proof", () => {
	it("keeps the existing lock record as the custody proof when publication is contended", async () => {
		const root = await temporaryDirectory();
		const lock = path.join(root, "scope.lock");
		const existing = '{"attemptId":"winner"}\n';
		await fs.writeFile(lock, existing);
		await fs.chmod(lock, 0o600);
		const before = await fs.stat(lock, { bigint: true });
		const parent = await fs.stat(root, { bigint: true });

		expect(
			createPinnedLockFile(
				lock,
				parent.dev.toString(),
				parent.ino.toString(),
				Buffer.from('{"attemptId":"loser"}\n'),
			),
		).toBe("exists");

		const after = await fs.stat(lock, { bigint: true });
		expect({ dev: after.dev, ino: after.ino, mode: after.mode, size: after.size }).toEqual({
			dev: before.dev,
			ino: before.ino,
			mode: before.mode,
			size: before.size,
		});
		expect(await fs.readFile(lock, "utf8")).toBe(existing);
		expect(await fs.readdir(root)).toEqual(["scope.lock"]);
	});
});

describe.skipIf(process.platform !== "win32")("Windows native path identity", () => {
	it("reports the case-sensitivity flag for an ordinary directory", async () => {
		expect(directoryCaseSensitive(await temporaryDirectory())).toBe(false);
	});

	it("binds stream absence to the inspected directory and refuses a stream added before detach", async () => {
		const parent = await temporaryDirectory();
		const root = path.join(parent, "tree");
		const nested = path.join(root, "nested");
		await fs.mkdir(nested, { recursive: true });
		const stat = await fs.lstat(nested, { bigint: true });
		expect(windowsPayloadAbsentExpected(nested, stat.dev, stat.ino, true)).toBe(true);
		expect(windowsPayloadAbsentExpected(root, stat.dev, stat.ino, true)).toBe(false);
		const before = snapshotDirectoryTree(root);
		if (!before.ok || !before.snapshot) throw new Error(before.code ?? "Missing snapshot");
		const stream = `${nested}:retained`;
		await fs.writeFile(stream, "preserve");
		expect(windowsPayloadAbsentExpected(nested, stat.dev, stat.ino, true)).toBe(false);
		expect(snapshotDirectoryTree(root)).toMatchObject({ ok: false, code: "named_stream_unsupported" });
		const { parentDev: dev, parentIno: ino } = await parentIdentity(root);
		expect(exactRemoveDirectoryTree(root, before.snapshot, { dev, ino }, true).ok).toBe(false);
		expect(await fs.readFile(stream, "utf8")).toBe("preserve");
	});

	it("folds Windows ordinal case without Unicode expansions", () => {
		expect(windowsOrdinalCaseFold("session")).toBe("SESSION");
		expect(windowsOrdinalCaseFold("İ")).not.toBe(windowsOrdinalCaseFold("i̇"));
	});

	it.skipIf(!process.env.GJC_TEST_CASE_SENSITIVE_DIRECTORY)(
		"reports case-sensitive child names for a configured directory",
		() => {
			expect(directoryCaseSensitive(process.env.GJC_TEST_CASE_SENSITIVE_DIRECTORY!)).toBe(true);
		},
	);

	it.skipIf(!process.env.GJC_TEST_UNC_CASE_SENSITIVE_DIRECTORY)(
		"queries case-sensitive child names on a configured UNC share",
		() => {
			expect(directoryCaseSensitive(process.env.GJC_TEST_UNC_CASE_SENSITIVE_DIRECTORY!)).toBe(true);
		},
	);

	it.skipIf(!process.env.GJC_TEST_UNC_CASE_INSENSITIVE_DIRECTORY)(
		"queries case-insensitive child names on a configured UNC share",
		() => {
			expect(directoryCaseSensitive(process.env.GJC_TEST_UNC_CASE_INSENSITIVE_DIRECTORY!)).toBe(false);
		},
	);

	it("keeps retained publication refusal structured on Windows", async () => {
		const root = await temporaryDirectory();
		let refusal: unknown;
		try {
			retainBrokerPublication(root);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toMatchObject({ code: "GenericFailure" });
		expect((refusal as Error).message).toContain(
			"Retained broker publication authority is unavailable. [retained-publication object=sdk; reason=unsupported-platform]",
		);
	});

	it("rejects final and ancestor reparse points for every owner-only ACL operation", async () => {
		const root = await temporaryDirectory();
		const target = path.join(root, "target");
		const alias = path.join(root, "alias");
		const file = path.join(target, "state.json");
		await fs.mkdir(target);
		await fs.writeFile(file, "{}");
		await fs.symlink(target, alias, "junction");

		const rejected = { ok: false, code: "reparse_point" } as const;
		expect(repairOwnerOnlyPathSecurityExpected(alias, "directory", 0n, 0n)).toEqual(rejected);
		expect(repairOwnerOnlyPathSecurityExpected(path.join(alias, "state.json"), "file", 0n, 0n)).toEqual(rejected);
		expect(verifyOwnerOnlyPathSecurityExpected(alias, "directory", 0n, 0n)).toEqual(rejected);
		expect(verifyOwnerOnlyPathSecurityExpected(path.join(alias, "state.json"), "file", 0n, 0n)).toEqual(rejected);
		expect(applyOwnerOnlyPathSecurity(alias, "directory")).toEqual(rejected);
		expect(verifyOwnerOnlyPathSecurity(alias, "directory")).toEqual(rejected);
		expect(applyOwnerOnlyPathSecurity(path.join(alias, "state.json"), "file")).toEqual(rejected);
		expect(verifyOwnerOnlyPathSecurity(path.join(alias, "state.json"), "file")).toEqual(rejected);
	});
	it("rejects an ancestor junction inserted after exact identity capture without touching its target", async () => {
		const root = await temporaryDirectory();
		const managed = path.join(root, "managed");
		const relocated = path.join(root, "relocated");
		const file = path.join(managed, "state.jsonl");
		await fs.mkdir(managed);
		await fs.writeFile(file, "authorized");
		const stat = await fs.stat(file, { bigint: true });
		await fs.rename(managed, relocated);
		await fs.symlink(relocated, managed, "junction");

		const identity = {
			dev: stat.dev,
			ino: stat.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			sha256: sha256("authorized"),
		};
		expect(exactUnlink(file, identity)).toEqual({ ok: false, code: "reparse_point" });
		expect(await fs.readFile(path.join(relocated, "state.jsonl"), "utf8")).toBe("authorized");
		expect(verifyOwnerOnlyPathSecurity(file, "file")).toEqual({ ok: false, code: "reparse_point" });
	});
	it("binds exact replacement to both staged source and destination identities", async () => {
		const root = await temporaryDirectory();
		const source = path.join(root, "staged.json");
		const destination = path.join(root, "state.json");
		await fs.writeFile(source, "new-state");
		await fs.writeFile(destination, "old-state");
		const sourceStat = await fs.stat(source, { bigint: true });
		const destinationStat = await fs.stat(destination, { bigint: true });
		const parent = await parentIdentity(source);
		const sourceIdentity = {
			...parent,
			dev: sourceStat.dev,
			ino: sourceStat.ino,
			size: sourceStat.size,
			mtimeNs: sourceStat.mtimeNs,
			sha256: sha256("new-state"),
		};
		const destinationIdentity = {
			...parent,
			dev: destinationStat.dev,
			ino: destinationStat.ino,
			size: destinationStat.size,
			mtimeNs: destinationStat.mtimeNs,
			sha256: sha256("old-state"),
		};
		const result = exactReplacePath(source, destination, sourceIdentity, destinationIdentity);
		const published = await fs.stat(destination, { bigint: true });
		expect(published.ino).toBe(sourceStat.ino);
		expect(result).toEqual({
			ok: true,
			identity: {
				dev: BigInt.asUintN(64, published.dev).toString(),
				ino: BigInt.asUintN(64, published.ino).toString(),
				nlink: "1",
				size: sourceStat.size.toString(),
				mtimeNs: published.mtimeNs.toString(),
				ctimeNs: published.ctimeNs.toString(),
			},
		});
		expect(await fs.readFile(destination, "utf8")).toBe("new-state");
		await expect(fs.access(source)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("publishes a retained self-replacement for owner-only executables (#6096)", async () => {
		// exactReplaceRetained reads each retained handle's owner and DACL to enforce
		// the no-shared-write invariant. Without READ_CONTROL on those handles,
		// GetSecurityInfo fails and every real Windows `gjc update` stopped at
		// acl_unavailable before promotion.
		const root = await temporaryDirectory();
		const source = path.join(root, "staged.exe");
		const destination = path.join(root, "gjc.exe");
		const user = process.env.USERNAME;
		if (!user) throw new Error("Missing Windows username");
		await fs.writeFile(source, "new-binary");
		await fs.writeFile(destination, "old-binary");
		// Exact replacement validates ownership as well as the DACL; pin the
		// fixture owner instead of relying on the runner's temp-file default.
		await runIcacls(source, "/setowner", user);
		await runIcacls(destination, "/setowner", user);
		expect(applyOwnerOnlyPathSecurity(source, "file")).toEqual({ ok: true });
		expect(applyOwnerOnlyPathSecurity(destination, "file")).toEqual({ ok: true });
		const parent = await parentIdentity(source);
		const identity = async (pathname: string, contents: string) => {
			const stat = await fs.stat(pathname, { bigint: true });
			return {
				...parent,
				dev: stat.dev,
				ino: stat.ino,
				nlink: stat.nlink,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: sha256(contents),
			};
		};

		const result = exactReplaceRetained(
			source,
			destination,
			"gjc.exe.backup",
			await identity(source, "new-binary"),
			await identity(destination, "old-binary"),
		);

		expect(result.code).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(await fs.readFile(destination, "utf8")).toBe("new-binary");
		expect(await fs.readFile(path.join(root, "gjc.exe.backup"), "utf8")).toBe("old-binary");
	});

	async function retainedReplaceFixture(root: string) {
		const source = path.join(root, "staged.exe");
		const destination = path.join(root, "gjc.exe");
		await fs.writeFile(source, "new-binary");
		await fs.writeFile(destination, "old-binary");
		const parent = await parentIdentity(source);
		const identity = async (pathname: string, contents: string) => {
			const stat = await fs.stat(pathname, { bigint: true });
			return {
				...parent,
				dev: stat.dev,
				ino: stat.ino,
				nlink: stat.nlink,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: sha256(contents),
			};
		};
		return {
			source,
			destination,
			replace: async () =>
				exactReplaceRetained(
					source,
					destination,
					"gjc.exe.backup",
					await identity(source, "new-binary"),
					await identity(destination, "old-binary"),
				),
		};
	}

	// What a default %LOCALAPPDATA%\gjc install inherits (#6096, #6916).
	async function applyDefaultProfileDacl(pathname: string, user: string): Promise<void> {
		await runIcacls(pathname, "/inheritance:r", "/grant:r", `${user}:F`, "*S-1-5-18:F", "*S-1-5-32-544:F");
	}

	it("publishes over an executable carrying the default profile DACL and an Administrators owner", async () => {
		// An elevated token's default owner is BUILTIN\Administrators, and the
		// profile DACL grants SYSTEM and Administrators full control. Both are
		// trusted principals, so a stock elevated install must update.
		const user = process.env.USERNAME;
		if (!user) throw new Error("Missing Windows username");
		const root = await temporaryDirectory();
		const fixture = await retainedReplaceFixture(root);
		for (const pathname of [fixture.source, fixture.destination]) {
			await applyDefaultProfileDacl(pathname, user);
			await runIcacls(pathname, "/setowner", "*S-1-5-32-544");
		}

		const result = await fixture.replace();

		expect(result.code).toBeUndefined();
		expect(result.ok).toBe(true);
		expect(await fs.readFile(fixture.destination, "utf8")).toBe("new-binary");
		expect(await fs.readFile(path.join(root, "gjc.exe.backup"), "utf8")).toBe("old-binary");
	});

	it("accepts a read/execute grant for another principal but refuses a shared write grant", async () => {
		const user = process.env.USERNAME;
		if (!user) throw new Error("Missing Windows username");
		const readOnlyRoot = await temporaryDirectory();
		const readOnly = await retainedReplaceFixture(readOnlyRoot);
		for (const pathname of [readOnly.source, readOnly.destination]) {
			await applyDefaultProfileDacl(pathname, user);
			// (RX) carries SYNCHRONIZE; it must not count as a write grant (#6096).
			await runIcacls(pathname, "/grant", "*S-1-5-32-545:RX");
		}
		expect(await readOnly.replace()).toMatchObject({ ok: true });

		const sharedRoot = await temporaryDirectory();
		const shared = await retainedReplaceFixture(sharedRoot);
		for (const pathname of [shared.source, shared.destination]) {
			await applyDefaultProfileDacl(pathname, user);
			await runIcacls(pathname, "/grant", "*S-1-5-32-545:M");
		}
		expect(await shared.replace()).toMatchObject({ ok: false, code: "acl_present" });
		expect(await fs.readFile(shared.destination, "utf8")).toBe("old-binary");
		expect(await fs.readFile(shared.source, "utf8")).toBe("new-binary");
	});

	it("retries a transient destination sharing violation and succeeds after the holder releases", async () => {
		// Issue #4330: a concurrent holder that denies delete sharing on the
		// destination makes the exact-replace destination open fail with
		// STATUS_SHARING_VIOLATION before any namespace mutation. The native
		// destination open retries a bounded number of times, so releasing the
		// holder within the budget completes the replacement exactly once.
		const root = await temporaryDirectory();
		const source = path.join(root, "staged.json");
		const destination = path.join(root, "state.json");
		const marker = path.join(root, "holder-ready");
		const holder = path.join(root, "holder.cjs");
		await fs.writeFile(source, "new-state");
		await fs.writeFile(destination, "old-state");
		const sourceStat = await fs.stat(source, { bigint: true });
		const destinationStat = await fs.stat(destination, { bigint: true });
		const parent = await parentIdentity(source);
		const sourceIdentity = {
			...parent,
			dev: sourceStat.dev,
			ino: sourceStat.ino,
			size: sourceStat.size,
			mtimeNs: sourceStat.mtimeNs,
			sha256: sha256("new-state"),
		};
		const destinationIdentity = {
			...parent,
			dev: destinationStat.dev,
			ino: destinationStat.ino,
			size: destinationStat.size,
			mtimeNs: destinationStat.mtimeNs,
			sha256: sha256("old-state"),
		};
		// `r+` opens without delete sharing (same share semantics the existing
		// "refuses exact unlink while another writer can mutate the file" test
		// relies on), so the parent's DELETE-requesting destination open fails
		// with STATUS_SHARING_VIOLATION until the child closes.
		await Bun.write(
			holder,
			`const fs = require("node:fs");
const [file, ready, holdMs] = process.argv.slice(2);
const fd = fs.openSync(file, "r+");
fs.writeFileSync(ready, "ready");
setTimeout(() => { try { fs.closeSync(fd); } catch {} process.exit(0); }, Number(holdMs));\n`,
		);
		const child = Bun.spawn([process.execPath, holder, destination, marker, "1500"], {
			cwd: root,
			stdio: ["ignore", "pipe", "pipe"],
		});
		try {
			let ready = false;
			for (let attempt = 0; attempt < 400 && !ready; attempt++) {
				ready = await Bun.file(marker).exists();
				if (!ready) await Bun.sleep(25);
			}
			expect(ready).toBe(true);

			const result = exactReplacePath(source, destination, sourceIdentity, destinationIdentity);
			expect(result.ok).toBe(true);
			expect(result.windowsErrorCode).toBeUndefined();
			expect(await fs.readFile(destination, "utf8")).toBe("new-state");
			await expect(fs.access(source)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await child.exited;
		}
	});

	it("exhausts the transient retry budget with a specific sharing violation instead of mutating", async () => {
		// A holder that never releases within the bounded budget must fail with
		// the specific pre-mutation category (not a bare io_error), preserve the
		// underlying Windows status without leaking paths, and leave both the
		// staged source and the destination untouched so the caller can retry.
		const root = await temporaryDirectory();
		const source = path.join(root, "staged.json");
		const destination = path.join(root, "state.json");
		await fs.writeFile(source, "new-state");
		await fs.writeFile(destination, "old-state");
		const sourceStat = await fs.stat(source, { bigint: true });
		const destinationStat = await fs.stat(destination, { bigint: true });
		const parent = await parentIdentity(source);
		const sourceIdentity = {
			...parent,
			dev: sourceStat.dev,
			ino: sourceStat.ino,
			size: sourceStat.size,
			mtimeNs: sourceStat.mtimeNs,
			sha256: sha256("new-state"),
		};
		const destinationIdentity = {
			...parent,
			dev: destinationStat.dev,
			ino: destinationStat.ino,
			size: destinationStat.size,
			mtimeNs: destinationStat.mtimeNs,
			sha256: sha256("old-state"),
		};
		const holder = await fs.open(destination, "r+");
		try {
			const result = exactReplacePath(source, destination, sourceIdentity, destinationIdentity);
			expect(result.ok).toBe(false);
			expect(result.code).toBe("sharing_violation");
			expect(result.windowsErrorCode).toBe("0xC0000043");
			// Pre-mutation: no detached/retained namespace evidence, so nothing was
			// renamed or unlinked and the caller may safely retry.
			expect(result.detachedPath).toBeUndefined();
			expect(result.retainedSuccessorPath).toBeUndefined();
			expect(result.retainedPlaceholderPath).toBeUndefined();
			expect(result.retainedUnknownPath).toBeUndefined();
			expect(await fs.readFile(destination, "utf8")).toBe("old-state");
			expect(await fs.readFile(source, "utf8")).toBe("new-state");
		} finally {
			await holder.close();
		}
	});

	it("rejects a substituted staged source before deleting the exact destination", async () => {
		const root = await temporaryDirectory();
		const source = path.join(root, "staged.json");
		const retainedSource = path.join(root, "retained-staged.json");
		const destination = path.join(root, "state.json");
		await fs.writeFile(source, "authorized-stage");
		await fs.writeFile(destination, "old-state");
		const sourceStat = await fs.stat(source, { bigint: true });
		const destinationStat = await fs.stat(destination, { bigint: true });
		const parent = await parentIdentity(source);
		const sourceIdentity = {
			...parent,
			dev: sourceStat.dev,
			ino: sourceStat.ino,
			size: sourceStat.size,
			mtimeNs: sourceStat.mtimeNs,
			sha256: sha256("authorized-stage"),
		};
		const destinationIdentity = {
			...parent,
			dev: destinationStat.dev,
			ino: destinationStat.ino,
			size: destinationStat.size,
			mtimeNs: destinationStat.mtimeNs,
			sha256: sha256("old-state"),
		};
		await fs.rename(source, retainedSource);
		await fs.writeFile(source, "substituted-stage");

		expect(exactReplacePath(source, destination, sourceIdentity, destinationIdentity)).toEqual({
			ok: false,
			code: "identity_mismatch",
		});
		expect(await fs.readFile(destination, "utf8")).toBe("old-state");
		expect(await fs.readFile(source, "utf8")).toBe("substituted-stage");
		expect(await fs.readFile(retainedSource, "utf8")).toBe("authorized-stage");
	});

	it("rejects exact unlink while a foreign hard link preserves transcript bytes", async () => {
		const root = await temporaryDirectory();
		const target = path.join(root, "session.jsonl");
		const alias = path.join(root, "foreign-session.jsonl");
		const contents = "transcript payload";
		await fs.writeFile(target, contents);
		await fs.link(target, alias);
		const stat = await fs.stat(target, { bigint: true });

		expect(
			exactUnlink(target, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: sha256(contents),
			}),
		).toEqual({ ok: false, code: "hard_link_unsupported" });
		expect(await fs.readFile(target, "utf8")).toBe(contents);
		expect(await fs.readFile(alias, "utf8")).toBe(contents);
	});

	it("rejects exact replacement when the staged source has a foreign hard link", async () => {
		const root = await temporaryDirectory();
		const source = path.join(root, "source.json");
		const sourceAlias = path.join(root, "source-alias.json");
		const destination = path.join(root, "destination.json");
		await fs.writeFile(source, "new-state");
		await fs.link(source, sourceAlias);
		await fs.writeFile(destination, "old-state");
		const [sourceStat, destinationStat] = await Promise.all([
			fs.stat(source, { bigint: true }),
			fs.stat(destination, { bigint: true }),
		]);
		const parent = await parentIdentity(source);

		expect(
			exactReplacePath(
				source,
				destination,
				{
					...parent,
					dev: sourceStat.dev,
					ino: sourceStat.ino,
					size: sourceStat.size,
					mtimeNs: sourceStat.mtimeNs,
					sha256: sha256("new-state"),
				},
				{
					...parent,
					dev: destinationStat.dev,
					ino: destinationStat.ino,
					size: destinationStat.size,
					mtimeNs: destinationStat.mtimeNs,
					sha256: sha256("old-state"),
				},
			),
		).toEqual({ ok: false, code: "hard_link_unsupported" });
		expect(await fs.readFile(source, "utf8")).toBe("new-state");
		expect(await fs.readFile(sourceAlias, "utf8")).toBe("new-state");
		expect(await fs.readFile(destination, "utf8")).toBe("old-state");
	});

	it("rejects exact replacement when the committed destination has a foreign hard link", async () => {
		const root = await temporaryDirectory();
		const source = path.join(root, "source.json");
		const destination = path.join(root, "destination.json");
		const destinationAlias = path.join(root, "destination-alias.json");
		await fs.writeFile(source, "new-state");
		await fs.writeFile(destination, "old-state");
		await fs.link(destination, destinationAlias);
		const [sourceStat, destinationStat] = await Promise.all([
			fs.stat(source, { bigint: true }),
			fs.stat(destination, { bigint: true }),
		]);
		const parent = await parentIdentity(source);

		expect(
			exactReplacePath(
				source,
				destination,
				{
					...parent,
					dev: sourceStat.dev,
					ino: sourceStat.ino,
					size: sourceStat.size,
					mtimeNs: sourceStat.mtimeNs,
					sha256: sha256("new-state"),
				},
				{
					...parent,
					dev: destinationStat.dev,
					ino: destinationStat.ino,
					size: destinationStat.size,
					mtimeNs: destinationStat.mtimeNs,
					sha256: sha256("old-state"),
				},
			),
		).toEqual({ ok: false, code: "hard_link_unsupported" });
		expect(await fs.readFile(source, "utf8")).toBe("new-state");
		expect(await fs.readFile(destination, "utf8")).toBe("old-state");
		expect(await fs.readFile(destinationAlias, "utf8")).toBe("old-state");
	});

	it("rejects exact restore when retained content has a foreign hard link", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-delete-session");
		const alias = path.join(root, "foreign-session.jsonl");
		const original = path.join(root, "session.jsonl");
		const contents = "retained transcript";
		await fs.writeFile(detached, contents);
		await fs.link(detached, alias);
		const stat = await fs.stat(detached, { bigint: true });
		const parent = await parentIdentity(detached);

		expect(
			exactRestore(detached, original, {
				...parent,
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: sha256(contents),
			}),
		).toEqual({ ok: false, code: "hard_link_unsupported" });
		expect(await fs.readFile(detached, "utf8")).toBe(contents);
		expect(await fs.readFile(alias, "utf8")).toBe(contents);
		await expect(fs.stat(original)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("refuses a directory restore before mutation while a peer holds a child open, then completes", async () => {
		// NTFS refuses to rename a directory while any handle is open on a file inside it,
		// even one opened with FILE_SHARE_DELETE. A lock waiter reading `<lock>/info` holds
		// exactly such a handle, which is why file-lock publication rollback retries this
		// pre-mutation refusal instead of failing on the first attempt.
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-lock-pending");
		const original = path.join(root, "session.lock");
		await fs.mkdir(detached);
		await fs.writeFile(path.join(detached, "info"), "owner");
		const stat = await fs.stat(detached, { bigint: true });
		const identity = {
			...(await parentIdentity(detached)),
			dev: stat.dev,
			ino: stat.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			directory: true,
		};

		const reader = await fs.open(path.join(detached, "info"), "r");
		try {
			expect(exactRestore(detached, original, identity)).toEqual({ ok: false, code: "access_denied" });
			expect(await fs.readFile(path.join(detached, "info"), "utf8")).toBe("owner");
			await expect(fs.stat(original)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await reader.close();
		}

		expect(exactRestore(detached, original, identity)).toEqual({ ok: true });
		expect(await fs.readFile(path.join(original, "info"), "utf8")).toBe("owner");
	});

	it("rejects exact tree removal when a child gains a foreign hard link", async () => {
		const root = await temporaryDirectory();
		const tree = path.join(root, "tree");
		const child = path.join(tree, "artifact.bin");
		const alias = path.join(root, "foreign-artifact.bin");
		await fs.mkdir(tree);
		await fs.writeFile(child, "artifact payload");
		const snapshot = snapshotDirectoryTree(tree);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error("Missing tree snapshot");
		await fs.link(child, alias);

		expect(exactRemoveDirectoryTree(tree, snapshot.snapshot)).toMatchObject({
			ok: false,
			code: "hard_link_unsupported",
		});
		expect(await fs.readFile(child, "utf8")).toBe("artifact payload");
		expect(await fs.readFile(alias, "utf8")).toBe("artifact payload");
	});

	it("refuses exact unlink while another writer can mutate the file", async () => {
		const root = await temporaryDirectory();
		const target = path.join(root, "contended.jsonl");
		await fs.writeFile(target, "contended transcript");
		const stat = await fs.stat(target, { bigint: true });
		const writer = await fs.open(target, "r+");
		try {
			expect(
				exactUnlink(target, {
					dev: stat.dev,
					ino: stat.ino,
					size: stat.size,
					mtimeNs: stat.mtimeNs,
					sha256: sha256("contended transcript"),
				}),
			).toMatchObject({ ok: false });
			expect(await fs.readFile(target, "utf8")).toBe("contended transcript");
		} finally {
			await writer.close();
		}
	});

	it("refuses exact restore while another writer can mutate retained content", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-delete-contended");
		const original = path.join(root, "contended.jsonl");
		await fs.writeFile(detached, "retained content");
		const stat = await fs.stat(detached, { bigint: true });
		const parent = await parentIdentity(detached);
		const writer = await fs.open(detached, "r+");
		try {
			expect(
				exactRestore(detached, original, {
					...parent,
					dev: stat.dev,
					ino: stat.ino,
					size: stat.size,
					mtimeNs: stat.mtimeNs,
					sha256: sha256("retained content"),
				}),
			).toMatchObject({ ok: false });
			expect(await fs.readFile(detached, "utf8")).toBe("retained content");
			await expect(fs.stat(original)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await writer.close();
		}
	});

	it("refuses exact tree removal while another writer can mutate a child", async () => {
		const root = await temporaryDirectory();
		const tree = path.join(root, "contended-tree");
		const child = path.join(tree, "artifact.bin");
		await fs.mkdir(tree);
		await fs.writeFile(child, "contended artifact");
		const snapshot = snapshotDirectoryTree(tree);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error("Missing tree snapshot");
		const writer = await fs.open(child, "r+");
		try {
			expect(exactRemoveDirectoryTree(tree, snapshot.snapshot)).toMatchObject({ ok: false });
			expect(await fs.readFile(child, "utf8")).toBe("contended artifact");
		} finally {
			await writer.close();
		}
	});
	it("reports a lock detach blocked by an open child handle as access_denied and succeeds after close", async () => {
		// NTFS refuses to rename a directory with STATUS_ACCESS_DENIED while any
		// handle is open on a child, even one that shares read, write, and delete.
		// File-lock release detaches `<lock>` this way while waiters read
		// `<lock>/info`; the denial is contention, not an owner mismatch.
		const root = await temporaryDirectory();
		const lock = path.join(root, "state.lock");
		const info = path.join(lock, "info");
		await fs.mkdir(lock);
		await fs.writeFile(info, "owner record");
		const snapshot = snapshotDirectoryTree(lock);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
		const parent = await fs.stat(root, { bigint: true });
		const parentIdentity = { dev: parent.dev, ino: parent.ino };

		const reader = await fs.open(info, "r");
		try {
			const blocked = exactRemoveDirectoryTree(lock, snapshot.snapshot, parentIdentity, true);
			expect(blocked).toMatchObject({ ok: false, code: "access_denied" });
			expect(blocked.detachedPath).toBeUndefined();
			expect(await fs.readFile(info, "utf8")).toBe("owner record");
		} finally {
			await reader.close();
		}

		const detachedPath = `${lock}.removing`;
		expect(exactRemoveDirectoryTree(lock, snapshot.snapshot, parentIdentity, true)).toEqual({
			ok: true,
			detachedPath,
		});
		expect(await fs.readFile(path.join(detachedPath, "info"), "utf8")).toBe("owner record");
	});
	it("rejects a replaced ancestor junction during exact restore and retains detached content", async () => {
		const root = await temporaryDirectory();
		const managed = path.join(root, "managed");
		const relocated = path.join(root, "relocated");
		const original = path.join(managed, "state.jsonl");
		const detached = path.join(managed, ".gjc-delete-state");
		await fs.mkdir(managed);
		await fs.writeFile(original, "authorized");
		const stat = await fs.stat(original, { bigint: true });
		const parent = await parentIdentity(original);
		const identity = {
			...parent,
			dev: stat.dev,
			ino: stat.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			sha256: sha256("authorized"),
			quarantineName: path.basename(detached),
			detachOnly: true,
		};
		expect(exactUnlink(original, identity)).toEqual({ ok: true, detachedPath: detached });
		await fs.rename(managed, relocated);
		await fs.symlink(relocated, managed, "junction");

		expect(exactRestore(detached, original, identity)).toEqual({ ok: false, code: "reparse_point" });
		expect(await fs.readFile(path.join(relocated, ".gjc-delete-state"), "utf8")).toBe("authorized");
	});

	it("replaces inherited ACLs with a protected owner-only DACL without changing content", async () => {
		const root = await temporaryDirectory();
		const directory = path.join(root, "managed");
		const file = path.join(directory, "state.json");
		const contents = '{"preserve":"payload"}';
		await fs.mkdir(directory);
		await fs.writeFile(file, contents);

		expectRepairableOwnerOnlyMismatch(verifyOwnerOnlyPathSecurity(directory, "directory"));
		expectRepairableOwnerOnlyMismatch(verifyOwnerOnlyPathSecurity(file, "file"));
		expect(applyOwnerOnlyPathSecurity(directory, "directory")).toEqual({ ok: true });
		expect(applyOwnerOnlyPathSecurity(file, "file")).toEqual({ ok: true });
		expect(verifyOwnerOnlyPathSecurity(directory, "directory")).toEqual({ ok: true });
		expect(verifyOwnerOnlyPathSecurity(file, "file")).toEqual({ ok: true });
		expect(await fs.readFile(file, "utf8")).toBe(contents);
	});
	it("accepts a BUILTIN Administrators-owned managed directory with the current user's safe DACL", async () => {
		const root = await temporaryDirectory();
		const directory = path.join(root, "managed-admin-owned");
		const user = process.env.USERNAME;
		if (!user) throw new Error("Missing Windows username");
		await fs.mkdir(directory);
		expect(applyOwnerOnlyPathSecurity(directory, "directory")).toEqual({ ok: true });

		try {
			await runIcacls(directory, "/setowner", "*S-1-5-32-544");
			expect(verifyOwnerOnlyPathSecurity(directory, "directory")).toEqual({ ok: true });
		} finally {
			await runIcacls(directory, "/setowner", user);
		}
	});
	it("continues rejecting managed directories owned by SYSTEM", async () => {
		const root = await temporaryDirectory();
		const directory = path.join(root, "managed-system-owned");
		const user = process.env.USERNAME;
		if (!user) throw new Error("Missing Windows username");
		await fs.mkdir(directory);
		expect(applyOwnerOnlyPathSecurity(directory, "directory")).toEqual({ ok: true });

		try {
			await runIcacls(directory, "/setowner", "*S-1-5-18");
			expect(verifyOwnerOnlyPathSecurity(directory, "directory")).toEqual({
				ok: false,
				code: "owner_mismatch",
			});
		} finally {
			await runIcacls(directory, "/setowner", user);
		}
	});
	it("keeps owner_mismatch for a denied owner-only open while other operations report access_denied", async () => {
		// Another user's owner-only directory denies this user's traversal and
		// READ_CONTROL opens. Managed-session repair routing and the tmux
		// foreign-owner skip read that denial as `owner_mismatch`; every other
		// path-identity operation reports the same NTSTATUS as `access_denied`.
		const user = process.env.USERNAME;
		if (!user) throw new Error("Missing Windows username");
		const root = await temporaryDirectory();
		const guarded = path.join(root, "guarded");
		const target = path.join(guarded, "managed");
		await fs.mkdir(target, { recursive: true });

		await runIcacls(guarded, "/deny", `${user}:(X)`);
		try {
			expect(verifyOwnerOnlyPathSecurity(target, "directory")).toEqual({ ok: false, code: "owner_mismatch" });
			expect(applyOwnerOnlyPathSecurity(target, "directory")).toEqual({ ok: false, code: "owner_mismatch" });
			expect(snapshotDirectoryTree(target)).toEqual({ ok: false, code: "access_denied" });
		} finally {
			await runIcacls(guarded, "/remove:d", user);
		}
		expect(snapshotDirectoryTree(target).ok).toBe(true);
	});
	it("repairs a legacy inherited ACL only for the captured directory and file identities", async () => {
		const root = await temporaryDirectory();
		const directory = path.join(root, "legacy-managed");
		const file = path.join(directory, "state.json");
		const contents = '{"legacy":true}';
		await fs.mkdir(directory);
		await fs.writeFile(file, contents);
		const directoryStat = await fs.stat(directory, { bigint: true });
		const fileStat = await fs.stat(file, { bigint: true });

		expectRepairableOwnerOnlyMismatch(verifyOwnerOnlyPathSecurity(directory, "directory"));
		expectRepairableOwnerOnlyMismatch(verifyOwnerOnlyPathSecurity(file, "file"));
		expect(repairOwnerOnlyPathSecurityExpected(file, "directory", fileStat.dev, fileStat.ino)).toMatchObject({
			ok: false,
		});
		expect(await fs.readFile(file, "utf8")).toBe(contents);
		expect(repairOwnerOnlyPathSecurityExpected(directory, "directory", directoryStat.dev, directoryStat.ino)).toEqual(
			{ ok: true },
		);
		expect(repairOwnerOnlyPathSecurityExpected(file, "file", fileStat.dev, fileStat.ino)).toEqual({ ok: true });
		expect(verifyOwnerOnlyPathSecurity(directory, "directory")).toEqual({ ok: true });
		expect(verifyOwnerOnlyPathSecurity(file, "file")).toEqual({ ok: true });
		expect(await fs.readFile(file, "utf8")).toBe(contents);
	});

	it("repairs an owner-correct DACL without requiring WRITE_OWNER", async () => {
		const root = await temporaryDirectory();
		const file = path.join(root, "dacl-only.json");
		const user = process.env.USERNAME;
		if (!user) throw new Error("Missing Windows username");
		await fs.writeFile(file, "owner-correct");
		expect(applyOwnerOnlyPathSecurity(file, "file")).toEqual({ ok: true });
		await runIcacls(file, "/inheritance:r", "/grant:r", `${user}:(RC,WDAC,S,D,RD,WD,AD,REA,WEA,X,DC,RA,WA)`);
		const identity = await fs.stat(file, { bigint: true });

		try {
			expect(verifyOwnerOnlyPathSecurity(file, "file")).toEqual({ ok: false, code: "acl_verify_failed" });
			expect(repairOwnerOnlyPathSecurityExpected(file, "file", identity.dev, identity.ino)).toEqual({ ok: true });
			expect(verifyOwnerOnlyPathSecurityExpected(file, "file", identity.dev, identity.ino)).toEqual({ ok: true });
			expect(await fs.readFile(file, "utf8")).toBe("owner-correct");
		} finally {
			await runIcacls(file, "/reset");
		}
	});
	it("verifies only the captured identity without mutating a swapped replacement", async () => {
		const root = await temporaryDirectory();
		const target = path.join(root, "target.json");
		const retained = path.join(root, "retained.json");
		await fs.writeFile(target, "authorized");
		expect(applyOwnerOnlyPathSecurity(target, "file")).toEqual({ ok: true });
		const identity = await fs.stat(target, { bigint: true });
		expect(verifyOwnerOnlyPathSecurityExpected(target, "file", identity.dev, identity.ino)).toEqual({ ok: true });
		await fs.rename(target, retained);
		await fs.writeFile(target, "replacement");

		expect(verifyOwnerOnlyPathSecurityExpected(target, "file", identity.dev, identity.ino)).toEqual({
			ok: false,
			code: "identity_mismatch",
		});
		expectRepairableOwnerOnlyMismatch(verifyOwnerOnlyPathSecurity(target, "file"));
		expect(await fs.readFile(target, "utf8")).toBe("replacement");
		expect(await fs.readFile(retained, "utf8")).toBe("authorized");
	});
	it("rejects a swapped replacement before any expected-identity ACL repair", async () => {
		const root = await temporaryDirectory();
		const target = path.join(root, "target.json");
		const retained = path.join(root, "retained.json");
		await fs.writeFile(target, "authorized");
		const identity = await fs.stat(target, { bigint: true });
		await fs.rename(target, retained);
		await fs.writeFile(target, "replacement");

		expect(repairOwnerOnlyPathSecurityExpected(target, "file", identity.dev, identity.ino)).toEqual({
			ok: false,
			code: "identity_mismatch",
		});
		expect(await fs.readFile(target, "utf8")).toBe("replacement");
		expect(await fs.readFile(retained, "utf8")).toBe("authorized");
	});
	it("rejects a contended cross-parent destination without replacing its committed bytes", async () => {
		const root = await temporaryDirectory();
		const staging = path.join(root, "staging");
		const published = path.join(root, "published");
		const source = path.join(staging, "candidate.json");
		const destination = path.join(published, "candidate.json");
		await fs.mkdir(staging);
		await fs.mkdir(published);
		await fs.writeFile(source, "candidate-bytes");
		await fs.writeFile(destination, "committed-bytes");

		expect(renameNoReplacePath(source, destination)).toEqual({
			ok: false,
			code: "quarantine_collision",
			mutationState: "not_committed",
			durabilityState: "not_attempted",
			reason: "destination_exists",
			primitive: "windows_rename_noreplace",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
		});
		expect(await fs.readFile(destination, "utf8")).toBe("committed-bytes");
		expect(await fs.readFile(source, "utf8")).toBe("candidate-bytes");
	});

	it("reports a denied staged-source open as a pre-mutation access denial, not an owner mismatch", async () => {
		const root = await temporaryDirectory();
		const source = path.join(root, "staged");
		const destination = path.join(root, "published");
		const user = process.env.USERNAME;
		if (!user) throw new Error("Missing Windows username");
		await fs.mkdir(source);
		await fs.writeFile(path.join(source, "info"), "owner");
		// Deny DELETE on the source and DELETE_CHILD on its parent so the
		// publisher's DELETE-access source open fails with STATUS_ACCESS_DENIED.
		await runIcacls(source, "/deny", `${user}:(DE)`);
		await runIcacls(root, "/deny", `${user}:(DC)`);

		try {
			expect(renameNoReplacePath(source, destination)).toEqual({
				ok: false,
				code: "access_denied",
				mutationState: "not_committed",
				durabilityState: "not_attempted",
				reason: "access_denied",
				primitive: "windows_rename_noreplace",
				phase: "rename",
				diagnostic: { schemaVersion: 1, collectionState: "unavailable" },
			});
		} finally {
			await runIcacls(root, "/remove:d", user);
			await runIcacls(source, "/remove:d", user);
		}
		expect(await fs.readFile(path.join(source, "info"), "utf8")).toBe("owner");
		await expect(fs.stat(destination)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("does not delete a replacement when exact handle identity differs", async () => {
		const root = await temporaryDirectory();
		const file = path.join(root, "replacement.jsonl");
		await fs.writeFile(file, "replacement");
		const stat = await fs.stat(file, { bigint: true });

		expect(
			exactUnlink(file, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size + 1n,
				mtimeNs: stat.mtimeNs,
				sha256: sha256("replacement"),
			}),
		).toEqual({ ok: false, code: "identity_mismatch" });
		expect(await fs.readFile(file, "utf8")).toBe("replacement");
	});

	it("retains a same-object content mutation when its authorized digest is stale", async () => {
		const root = await temporaryDirectory();
		const file = path.join(root, "state.jsonl");
		await fs.writeFile(file, "original");
		const authorizedDigest = sha256("original");
		await fs.writeFile(file, "mutated!");
		const stat = await fs.stat(file, { bigint: true });

		expect(
			exactUnlink(file, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: authorizedDigest,
			}),
		).toEqual({ ok: false, code: "identity_mismatch" });
		expect(await fs.readFile(file, "utf8")).toBe("mutated!");
	});

	it("directly removes one authorized regular file without leaving exchange debris", async () => {
		const root = await temporaryDirectory();
		const file = path.join(root, "stale-debris");
		const directQuarantine = ".gjc-direct-unlink-test";
		await fs.writeFile(file, "stale");
		const stat = await fs.stat(file, { bigint: true });

		expect(
			exactUnlinkDirect(file, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: sha256("stale"),
				quarantineName: directQuarantine,
			}),
		).toEqual({ ok: true });
		await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.stat(path.join(root, directQuarantine))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("enforces requireHardLink without breaking one-link allowHardLink cleanup", async () => {
		const root = await temporaryDirectory();
		const file = path.join(root, "single-link.tmp");
		await fs.writeFile(file, "authorized");
		const stat = await fs.stat(file, { bigint: true });
		const parent = await parentIdentity(file);
		const identity = {
			dev: stat.dev,
			ino: stat.ino,
			nlink: stat.nlink,
			parentDev: parent.parentDev,
			parentIno: parent.parentIno,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			sha256: sha256("authorized"),
			quarantineName: ".single-link.cleanup",
			allowHardLink: true,
		};

		expect(exactUnlinkDirect(file, { ...identity, requireHardLink: true })).toEqual({
			ok: false,
			code: "hard_link_unsupported",
		});
		expect(await fs.readFile(file, "utf8")).toBe("authorized");
		expect(exactUnlinkDirect(file, identity)).toEqual({ ok: true });
		await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("retains a regular file when direct cleanup parent authority changes", async () => {
		const root = await temporaryDirectory();
		const file = path.join(root, "parent-bound-debris");
		await fs.writeFile(file, "stale");
		const stat = await fs.stat(file, { bigint: true });
		const parent = await parentIdentity(file);

		expect(
			exactUnlinkDirect(file, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: sha256("stale"),
				parentDev: parent.parentDev + 1n,
				parentIno: parent.parentIno,
				quarantineName: ".gjc-parent-mismatch",
			}),
		).toEqual({ ok: false, code: "parent_mismatch" });
		await expect(fs.readFile(file, "utf8")).resolves.toBe("stale");
	});

	it("atomically detaches only the identified directory to its preauthorized destination", async () => {
		const root = await temporaryDirectory();
		const directory = path.join(root, "artifact");
		const child = path.join(directory, "state.json");
		const quarantineName = ".gjc-delete-preauthorized";
		await fs.mkdir(directory);
		await fs.writeFile(child, "preserve");
		const stat = await fs.stat(directory, { bigint: true });

		const result = exactUnlink(directory, {
			dev: stat.dev,
			ino: stat.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			directory: true,
			quarantineName,
		});
		expect(result).toEqual({ ok: true, detachedPath: path.join(root, quarantineName) });
		expect(
			await fs.stat(directory).then(
				() => true,
				() => false,
			),
		).toBe(false);
		expect(await fs.readFile(path.join(result.detachedPath!, "state.json"), "utf8")).toBe("preserve");
	});
	it("detaches through the exact FILE_RENAME_INFO trailing-name offset", async () => {
		const root = await temporaryDirectory();
		const directory = path.join(root, "artifact-long-name");
		const quarantineName = `.gjc-${"q".repeat(190)}`;
		await fs.mkdir(directory);
		await fs.writeFile(path.join(directory, "state.json"), "preserve");
		const stat = await fs.stat(directory, { bigint: true });

		expect(
			exactUnlink(directory, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				directory: true,
				quarantineName,
			}),
		).toEqual({ ok: true, detachedPath: path.join(root, quarantineName) });
		expect(await fs.readFile(path.join(root, quarantineName, "state.json"), "utf8")).toBe("preserve");
	});
	it("keeps the detached authority when post-detach full-file digest verification succeeds", async () => {
		const root = await temporaryDirectory();
		const original = path.join(root, "state.jsonl");
		const detached = path.join(root, ".gjc-delete-state");
		const contents = "x".repeat(128 * 1024);
		await fs.writeFile(original, contents);
		const stat = await fs.stat(original, { bigint: true });

		expect(
			exactUnlink(original, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: sha256(contents),
				quarantineName: path.basename(detached),
				detachOnly: true,
			}),
		).toEqual({ ok: true, detachedPath: detached });
		expect(await fs.readFile(detached, "utf8")).toBe(contents);
	});

	it("restores a handle-bound detached regular file only when the full identity remains authorized", async () => {
		const root = await temporaryDirectory();
		const original = path.join(root, "state.jsonl");
		const detached = path.join(root, ".gjc-delete-state");
		await fs.writeFile(original, "authorized");
		const stat = await fs.stat(original, { bigint: true });
		const parent = await parentIdentity(original);
		const identity = {
			...parent,
			dev: stat.dev,
			ino: stat.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			sha256: sha256("authorized"),
			quarantineName: path.basename(detached),
			detachOnly: true,
		};

		expect(exactUnlink(original, identity)).toEqual({ ok: true, detachedPath: detached });
		expect(exactRestore(detached, original, identity)).toEqual({ ok: true });
		expect(await fs.readFile(original, "utf8")).toBe("authorized");
	});

	it("refuses a Windows exact-restore collision without clobbering either object", async () => {
		const root = await temporaryDirectory();
		const original = path.join(root, "state.jsonl");
		const detached = path.join(root, ".gjc-delete-state");
		await fs.writeFile(original, "authorized");
		const stat = await fs.stat(original, { bigint: true });
		const parent = await parentIdentity(original);
		const identity = {
			...parent,
			dev: stat.dev,
			ino: stat.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			sha256: sha256("authorized"),
			quarantineName: path.basename(detached),
			detachOnly: true,
		};

		expect(exactUnlink(original, identity)).toEqual({ ok: true, detachedPath: detached });
		await fs.writeFile(original, "replacement");
		expect(exactRestore(detached, original, identity)).toEqual({ ok: false, code: "collision" });
		expect(await fs.readFile(original, "utf8")).toBe("replacement");
		expect(await fs.readFile(detached, "utf8")).toBe("authorized");
	});

	it("refuses a detached Windows replacement whose digest no longer matches", async () => {
		const root = await temporaryDirectory();
		const original = path.join(root, "state.jsonl");
		const detached = path.join(root, ".gjc-delete-state");
		await fs.writeFile(original, "authorized");
		const stat = await fs.stat(original, { bigint: true });
		const parent = await parentIdentity(original);
		const identity = {
			...parent,
			dev: stat.dev,
			ino: stat.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			sha256: sha256("authorized"),
			quarantineName: path.basename(detached),
			detachOnly: true,
		};

		expect(exactUnlink(original, identity)).toEqual({ ok: true, detachedPath: detached });
		await fs.writeFile(detached, "replacement");
		expect(exactRestore(detached, original, identity)).toEqual({ ok: false, code: "identity_mismatch" });
		expect(await fs.readFile(detached, "utf8")).toBe("replacement");
		expect(
			await fs.stat(original).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	it("rejects ancestor junction exact deletes without touching their targets", async () => {
		const root = await temporaryDirectory();
		const target = path.join(root, "target");
		const junction = path.join(root, "junction");
		const file = path.join(target, "state.json");
		await fs.mkdir(target);
		await fs.writeFile(file, "preserve");
		await fs.symlink(target, junction, "junction");
		const stat = await fs.stat(file, { bigint: true });

		expect(
			exactUnlink(path.join(junction, "state.json"), {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: sha256("preserve"),
			}),
		).toEqual({ ok: false, code: "reparse_point" });
		expect(await fs.readFile(file, "utf8")).toBe("preserve");
	});

	it("rejects an ancestor replaced by a junction after authorization", async () => {
		const root = await temporaryDirectory();
		const parent = path.join(root, "managed");
		const target = path.join(root, "target");
		const file = path.join(parent, "state.jsonl");
		await fs.mkdir(parent);
		await fs.mkdir(target);
		await fs.writeFile(file, "authorized");
		const stat = await fs.stat(file, { bigint: true });
		await fs.rename(parent, path.join(root, "managed-retained"));
		await fs.symlink(target, parent, "junction");

		expect(
			exactUnlink(file, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				sha256: sha256("authorized"),
			}),
		).toEqual({ ok: false, code: "reparse_point" });
		expect(await fs.readFile(path.join(root, "managed-retained", "state.jsonl"), "utf8")).toBe("authorized");
	});

	it("rejects final junction directory detach without touching its target", async () => {
		const root = await temporaryDirectory();
		const target = path.join(root, "target");
		const junction = path.join(root, "junction");
		await fs.mkdir(target);
		await fs.writeFile(path.join(target, "state.json"), "preserve");
		await fs.symlink(target, junction, "junction");
		const stat = await fs.stat(target, { bigint: true });

		expect(
			exactUnlink(junction, {
				dev: stat.dev,
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				directory: true,
				quarantineName: ".gjc-delete-preauthorized",
			}),
		).toEqual({ ok: false, code: "reparse_point" });
		expect(await fs.readFile(path.join(target, "state.json"), "utf8")).toBe("preserve");
	});

	it("keeps local case aliases classified as the same volume identity", async () => {
		const root = await temporaryDirectory();
		const mixedCase = path.join(root, "MixedCase");
		await fs.mkdir(mixedCase);

		const direct = canonicalExistingDirectoryIdentity(mixedCase);
		const caseAlias = canonicalExistingDirectoryIdentity(path.join(root, "mixedcase"));
		expect(direct.ok).toBe(true);
		if (direct.ok) {
			expect(direct.fileId).toMatch(/^[0-9a-f]{32}$/);
			expect(direct.fileSystem).toBeDefined();
		}
		expect(caseAlias).toEqual(direct);
	});

	it("classifies UNC paths as unsupported network identities without probing a share", () => {
		expect(canonicalExistingDirectoryIdentity(String.raw`\\server\share\workspace`)).toEqual({
			ok: false,
			code: "network_unsupported",
		});
		expect(repairOwnerOnlyPathSecurityExpected(String.raw`\\server\share\workspace`, "directory", 0n, 0n)).toEqual({
			ok: false,
			code: "network_unsupported",
		});
	});

	it("classifies extended UNC paths as unsupported network identities without probing a share", () => {
		expect(canonicalExistingDirectoryIdentity(String.raw`\\?\UNC\server\share\workspace`)).toEqual({
			ok: false,
			code: "network_unsupported",
		});
	});

	it.skipIf(!process.env.GJC_TEST_SUBST_WORKSPACE)(
		"resolves a configured subst workspace through the local volume",
		() => {
			const substWorkspace = process.env.GJC_TEST_SUBST_WORKSPACE;
			if (!substWorkspace) throw new Error("Missing subst workspace");

			const resolved = canonicalExistingDirectoryIdentity(substWorkspace);
			expect(resolved.ok).toBe(true);
			if (resolved.ok) expect(resolved.canonicalPath).toStartWith("\\\\?\\Volume{");
		},
	);
	it("drops the child handle when an external holder blocks exact removal so the retry can finish", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached");
		const info = path.join(detached, "info");
		await fs.mkdir(detached);
		await fs.writeFile(info, "info");
		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);

		const held = fsSync.openSync(info, "r");
		try {
			// The holder keeps the directory non-empty, so this attempt cannot finish.
			expect(exactRemoveDirectoryTree(detached, snapshot.snapshot).ok).toBe(false);
		} finally {
			fsSync.closeSync(held);
		}

		// The failed attempt must not keep its own child handle. A leaked handle
		// makes this process the remaining holder, so the caller's retry with the
		// same snapshot would fail with sharing_violation forever.
		expect(exactRemoveDirectoryTree(detached, snapshot.snapshot)).toEqual({ ok: true });
		expect(fsSync.existsSync(detached)).toBe(false);
	});

	it("drops the child handle when quarantine of a staged lock info fails", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached");
		const info = path.join(detached, "info");
		await fs.mkdir(detached);
		await fs.writeFile(info, "info");
		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
		const infoEntry = snapshot.snapshot.entries.find(entry => entry.relativePath === "info");
		if (!infoEntry) throw new Error("missing info entry");
		// The quarantine rename opens `detached` as its target with
		// FILE_ADD_FILE. Windows 11 and Windows Server 2022 and earlier share
		// only READ|WRITE on that open, and Windows Server 2025 adds DELETE, so
		// a holder that lists `detached` while denying write sharing blocks it
		// on every version with a sharing violation. The tree itself is
		// unchanged and no earlier open requests write data on `detached`, so
		// validation passes and `info` is already open with FILE_SHARE_READ
		// and DELETE when the rename fails.
		const kernel32 = dlopen("kernel32.dll", {
			CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "i64"], returns: "i64" },
			CloseHandle: { args: ["i64"], returns: "u32" },
		});
		const widePath = Buffer.from(`${detached}\0`, "utf16le");
		const FILE_LIST_DIRECTORY = 0x0001;
		const FILE_SHARE_READ_DELETE = 0x1 | 0x4;
		const OPEN_EXISTING = 3;
		const FILE_FLAG_BACKUP_SEMANTICS = 0x0200_0000;
		const holder = kernel32.symbols.CreateFileW(
			ptr(widePath),
			FILE_LIST_DIRECTORY,
			FILE_SHARE_READ_DELETE,
			null,
			OPEN_EXISTING,
			FILE_FLAG_BACKUP_SEMANTICS,
			0n,
		);
		expect(holder).not.toBe(-1n);
		try {
			const first = exactRemoveDirectoryTree(detached, snapshot.snapshot);
			expect(first).toMatchObject({ ok: false, code: "sharing_violation" });
			expect(fsSync.existsSync(path.join(detached, treeQuarantineName(infoEntry)))).toBe(false);

			// Before the handle guard, the failed rename returned without
			// CloseHandle and this process kept `info` open with FILE_SHARE_READ,
			// so the delete below failed with EBUSY.
			expect(() => fsSync.rmSync(info)).not.toThrow();
		} finally {
			expect(kernel32.symbols.CloseHandle(holder)).not.toBe(0);
			kernel32.close();
		}
	});

	it("does not leave a hard-link snapshot failure holding the directory against rename", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached");
		const info = path.join(detached, "info");
		await fs.mkdir(detached);
		await fs.writeFile(info, "info");
		await fs.link(info, `${info}-link`);

		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot).toEqual({ ok: false, code: "hard_link_unsupported" });
		const published = path.join(root, "published");
		const renamed = renameNoReplacePath(detached, published);
		expect(renamed.ok).toBe(true);
		expect(
			await fs.stat(published).then(
				() => true,
				() => false,
			),
		).toBe(true);
	});

	it("snapshots and removes nested files and empty directories through retained NT handles", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached");
		await fs.mkdir(path.join(detached, "nested", "empty"), { recursive: true });
		await fs.writeFile(path.join(detached, "nested", "state.jsonl"), "authorized");
		await fs.writeFile(path.join(detached, "root.json"), "root");

		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
		expect(snapshot.snapshot.entries.map(entry => entry.relativePath)).toEqual([
			"",
			"nested",
			"nested/empty",
			"nested/state.jsonl",
			"root.json",
		]);
		expect(exactRemoveDirectoryTree(detached, snapshot.snapshot)).toEqual({ ok: true });
		expect(
			await fs.stat(detached).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	it("removes a staged lock tree with an info file on every attempt without an external holder", async () => {
		// Quarantining a child renames it inside its parent directory, and the
		// I/O manager opens that parent as the rename target without
		// FILE_SHARE_DELETE. Holding the parent with DELETE at that point made
		// every non-empty removal fail with sharing_violation, which wedged the
		// SDK broker's index lock cleanup after the first lock contention.
		const root = await temporaryDirectory();
		for (let attempt = 0; attempt < 3; attempt++) {
			const staged = path.join(root, `index.jsonl.lock.pending.${attempt}`);
			await fs.mkdir(staged);
			await fs.writeFile(path.join(staged, "info"), "x".repeat(296));
			const snapshot = snapshotDirectoryTree(staged);
			if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
			expect(exactRemoveDirectoryTree(staged, snapshot.snapshot)).toEqual({ ok: true });
			expect(fsSync.existsSync(staged)).toBe(false);
		}
	});

	it("rejects a descendant substitution after snapshot without deleting the replacement", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached");
		const state = path.join(detached, "state.jsonl");
		await fs.mkdir(detached);
		await fs.writeFile(state, "authorized");
		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
		await fs.rm(state);
		await fs.writeFile(state, "replacement");

		const result = exactRemoveDirectoryTree(detached, snapshot.snapshot);
		expect(result).toEqual({ ok: false, code: "identity_mismatch", detachedPath: detached });
		expect(await fs.readFile(state, "utf8")).toBe("replacement");
	});

	it("returns retained root evidence after a partial failure and allows a fresh retry", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached");
		const later = path.join(detached, "z-later.jsonl");
		await fs.mkdir(detached);
		await fs.writeFile(path.join(detached, "a-first.jsonl"), "first");
		await fs.writeFile(later, "later");
		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
		await fs.rm(later);
		await fs.writeFile(later, "replacement");

		const failed = exactRemoveDirectoryTree(detached, snapshot.snapshot);
		expect(failed).toEqual({ ok: false, code: "identity_mismatch", detachedPath: detached });
		expect(await fs.readFile(later, "utf8")).toBe("replacement");
		const retry = snapshotDirectoryTree(detached);
		expect(retry.ok).toBe(true);
		if (!retry.ok || !retry.snapshot) throw new Error(`retry snapshot failed: ${retry.code}`);
		expect(exactRemoveDirectoryTree(detached, retry.snapshot)).toEqual({ ok: true });
		expect(
			await fs.stat(detached).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});
	it("validates all nested siblings before quarantining an earlier sibling", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached-prevalidation");
		const earlier = path.join(detached, "a-earlier.jsonl");
		const later = path.join(detached, "nested", "z-later.jsonl");
		await fs.mkdir(path.dirname(later), { recursive: true });
		await fs.writeFile(earlier, "authorized-earlier");
		await fs.writeFile(later, "authorized-later");
		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);

		await fs.rm(later);
		await fs.writeFile(later, "substituted-later");

		expect(exactRemoveDirectoryTree(detached, snapshot.snapshot)).toEqual({
			ok: false,
			code: "identity_mismatch",
			detachedPath: detached,
		});
		expect(await fs.readFile(earlier, "utf8")).toBe("authorized-earlier");
		expect(await fs.readFile(later, "utf8")).toBe("substituted-later");
	});
	it("replays a previous child-removal prefix from the original snapshot", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached-prefix");
		const first = path.join(detached, "a-first.jsonl");
		await fs.mkdir(detached);
		await fs.writeFile(first, "first");
		await fs.writeFile(path.join(detached, "z-later.jsonl"), "later");
		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);

		await fs.rm(first);
		expect(exactRemoveDirectoryTree(detached, snapshot.snapshot)).toEqual({ ok: true });
	});
	it.skipIf(!process.env.GJC_TEST_CASE_SENSITIVE_DIRECTORY)(
		"preserves case-distinct direct children in a configured case-sensitive directory",
		async () => {
			const detached = process.env.GJC_TEST_CASE_SENSITIVE_DIRECTORY!;
			await fs.writeFile(path.join(detached, "State.jsonl"), "upper");
			await fs.writeFile(path.join(detached, "state.jsonl"), "lower");
			const snapshot = snapshotDirectoryTree(detached);
			expect(snapshot.ok).toBe(true);
			if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
			expect(snapshot.snapshot.entries.map(entry => entry.relativePath)).toEqual(["", "State.jsonl", "state.jsonl"]);
			expect(exactRemoveDirectoryTree(detached, snapshot.snapshot)).toEqual({ ok: true });
		},
	);
	it("removes nested read-only artifacts through their verified handles", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached-readonly");
		const nested = path.join(detached, "nested");
		const readonly = path.join(nested, "state.jsonl");
		await fs.mkdir(nested, { recursive: true });
		await fs.writeFile(readonly, "authorized");
		await fs.chmod(readonly, 0o444);
		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
		expect(exactRemoveDirectoryTree(detached, snapshot.snapshot)).toEqual({ ok: true });
	});
	it("replays a crash after deterministic child quarantine before delete", async () => {
		const root = await temporaryDirectory();
		const detached = path.join(root, ".gjc-detached-child-crash");
		const state = path.join(detached, "state.jsonl");
		await fs.mkdir(detached);
		await fs.writeFile(state, "authorized");
		const snapshot = snapshotDirectoryTree(detached);
		expect(snapshot.ok).toBe(true);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
		const stateEntry = snapshot.snapshot.entries.find(entry => entry.relativePath === "state.jsonl");
		if (!stateEntry) throw new Error("missing state entry");

		await fs.rename(state, path.join(detached, treeQuarantineName(stateEntry)));
		expect(exactRemoveDirectoryTree(detached, snapshot.snapshot)).toEqual({ ok: true });
		expect(
			await fs.stat(detached).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});
	it("records an actual ChangeTime custody proof for a stable tree with a divergent child", async () => {
		const parent = await temporaryDirectory();
		const tree = path.join(parent, "tree");
		const child = path.join(tree, "child");
		const file = path.join(child, "state.jsonl");
		await fs.mkdir(child, { recursive: true });
		await fs.writeFile(file, "stable artifacts");
		const renameUntilDistinct = async (target: string, away: string) => {
			const deadline = Date.now() + 5000;
			let stat = await fs.stat(target, { bigint: true });
			while (stat.ctimeNs === stat.mtimeNs) {
				if (Date.now() > deadline) throw new Error(`ChangeTime did not diverge for ${target}`);
				await fs.rename(target, away);
				await fs.rename(away, target);
				await new Promise(resolve => setTimeout(resolve, 20));
				stat = await fs.stat(target, { bigint: true });
			}
			return stat;
		};
		let fileStat = await fs.stat(file, { bigint: true });
		const fileDeadline = Date.now() + 5000;
		while (fileStat.ctimeNs === fileStat.mtimeNs) {
			if (Date.now() > fileDeadline) throw new Error(`ChangeTime did not diverge for ${file}`);
			await fs.chmod(file, 0o444);
			await fs.chmod(file, 0o644);
			await new Promise(resolve => setTimeout(resolve, 20));
			fileStat = await fs.stat(file, { bigint: true });
		}
		const childStat = await renameUntilDistinct(child, path.join(parent, "child-away"));
		const rootStat = await renameUntilDistinct(tree, path.join(parent, "tree-away"));
		expect(fileStat.ctimeNs).not.toBe(fileStat.mtimeNs);
		expect(childStat.ctimeNs).not.toBe(childStat.mtimeNs);
		expect(rootStat.ctimeNs).not.toBe(rootStat.mtimeNs);

		const snapshot = snapshotDirectoryTree(tree);
		if (!snapshot.ok || !snapshot.snapshot) throw new Error(`snapshot failed: ${snapshot.code}`);
		const rootEntry = snapshot.snapshot.entries.find(entry => entry.relativePath === "");
		const childEntry = snapshot.snapshot.entries.find(entry => entry.relativePath === "child");
		const fileEntry = snapshot.snapshot.entries.find(entry => entry.relativePath === "child/state.jsonl");
		if (!rootEntry || !childEntry || !fileEntry) throw new Error("missing snapshot entries");
		// Bun exposes NTFS ChangeTime as ctimeNs; GC compares these values against
		// its native tree snapshot before deleting a stable tree.
		expect(rootEntry.ctimeNs).toBe(rootStat.ctimeNs.toString());
		expect(rootEntry.mtimeNs).toBe(rootStat.mtimeNs.toString());
		expect(childEntry.ctimeNs).toBe(childStat.ctimeNs.toString());
		expect(childEntry.mtimeNs).toBe(childStat.mtimeNs.toString());
		expect(fileEntry.ctimeNs).toBe(fileStat.ctimeNs.toString());
		expect(fileEntry.mtimeNs).toBe(fileStat.mtimeNs.toString());
		expect(exactRemoveDirectoryTree(tree, snapshot.snapshot)).toEqual({ ok: true });
		expect(
			await fs.stat(tree).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	it("publishes a complete owner-only Windows pinned lock without staging residue (phase proof)", async () => {
		const root = await temporaryDirectory();
		const lock = path.join(root, "scope.lock");
		const record = '{"attemptId":"owner"}\n';
		const parent = await parentIdentity(lock);
		const created = createPinnedLockFile(
			lock,
			parent.parentDev.toString(),
			parent.parentIno.toString(),
			Buffer.from(record),
		);
		const stat = await fs.stat(lock, { bigint: true });
		expect(stat.isFile()).toBe(true);
		expect(created).toBe(`${stat.dev}:${stat.ino}`);
		expect(stat.nlink).toBe(1n);
		expect(stat.size).toBe(BigInt(Buffer.byteLength(record)));
		expect(await fs.readFile(lock, "utf8")).toBe(record);
		expect(verifyOwnerOnlyPathSecurityExpected(lock, "file", stat.dev, stat.ino)).toEqual({ ok: true });
		expect(await fs.readdir(root)).toEqual(["scope.lock"]);
	});

	it("keeps an existing Windows pinned lock unchanged on collision (phase proof)", async () => {
		const root = await temporaryDirectory();
		const lock = path.join(root, "scope.lock");
		const existing = '{"attemptId":"winner"}\n';
		await fs.writeFile(lock, existing);
		await fs.chmod(lock, 0o600);
		const before = await fs.stat(lock, { bigint: true });
		const parent = await parentIdentity(lock);
		expect(
			createPinnedLockFile(
				lock,
				parent.parentDev.toString(),
				parent.parentIno.toString(),
				Buffer.from('{"attemptId":"loser"}\n'),
			),
		).toBe("exists");
		const after = await fs.stat(lock, { bigint: true });
		expect({ dev: after.dev, ino: after.ino, size: after.size }).toEqual({
			dev: before.dev,
			ino: before.ino,
			size: before.size,
		});
		expect(await fs.readFile(lock, "utf8")).toBe(existing);
		expect(await fs.readdir(root)).toEqual(["scope.lock"]);

		const occupied = path.join(root, "directory.lock");
		await fs.mkdir(occupied);
		expect(
			createPinnedLockFile(
				occupied,
				parent.parentDev.toString(),
				parent.parentIno.toString(),
				Buffer.from('{"attemptId":"loser"}\n'),
			),
		).toBe("exists");
		const directoryStat = await fs.stat(occupied);
		expect(directoryStat.isDirectory()).toBe(true);
		expect((await fs.readdir(root)).sort()).toEqual(["directory.lock", "scope.lock"]);
	});

	it("publishes no Windows pinned lock or private staging after request failure (phase proof)", async () => {
		const root = await temporaryDirectory();
		const lock = path.join(root, "scope.lock");
		const parent = await parentIdentity(lock);
		expect(() =>
			createPinnedLockFile(
				lock,
				(parent.parentDev + 1n).toString(),
				parent.parentIno.toString(),
				Buffer.from('{"attemptId":"mismatch"}\n'),
			),
		).toThrow("identity_mismatch");
		expect(() =>
			createPinnedLockFile(lock, parent.parentDev.toString(), parent.parentIno.toString(), Buffer.alloc(0)),
		).toThrow("invalid_request");
		expect(await fs.readdir(root)).toEqual([]);
	});

	it("contrasts interrupted Windows private staging with atomic publication (phase proof)", async () => {
		const root = await temporaryDirectory();
		const lock = path.join(root, "scope.lock");
		const interrupted = path.join(root, ".gjc-pinned-lock-stage-interrupted");
		const partial = '{"attemptId":"interrupted"}';
		await fs.writeFile(interrupted, partial);
		expect(await fs.readdir(root)).toEqual([".gjc-pinned-lock-stage-interrupted"]);
		await expect(fs.stat(lock)).rejects.toMatchObject({ code: "ENOENT" });

		const record = '{"attemptId":"published"}\n';
		const parent = await parentIdentity(lock);
		const created = createPinnedLockFile(
			lock,
			parent.parentDev.toString(),
			parent.parentIno.toString(),
			Buffer.from(record),
		);
		const stat = await fs.stat(lock, { bigint: true });
		expect(created).toBe(`${stat.dev}:${stat.ino}`);
		expect(await fs.readFile(lock, "utf8")).toBe(record);
		expect(await fs.readFile(interrupted, "utf8")).toBe(partial);
		expect((await fs.readdir(root)).sort()).toEqual([".gjc-pinned-lock-stage-interrupted", "scope.lock"]);
		expect(verifyOwnerOnlyPathSecurityExpected(lock, "file", stat.dev, stat.ino)).toEqual({ ok: true });
	});
});
