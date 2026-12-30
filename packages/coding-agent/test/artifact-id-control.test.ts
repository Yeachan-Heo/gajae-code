import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import {
	initializeArtifactIdControl,
	inspectArtifactIdControl,
	reserveArtifactIds,
} from "../src/session/internal/artifact-id-control";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
} from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const exhausted = BigInt(Number.MAX_SAFE_INTEGER) + 1n;

function openStore(directory?: string, pathBacked = true): ManagedSessionDescendantStore {
	if (!directory) {
		directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-id-control-"));
		roots.push(directory);
	}
	const previous = ManagedSessionStorageTestHooks.forcePathBacked;
	try {
		ManagedSessionStorageTestHooks.forcePathBacked = pathBacked;
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(directory), directory);
		stores.push(store);
		return store;
	} finally {
		if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
		else ManagedSessionStorageTestHooks.forcePathBacked = previous;
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("artifact ID control", () => {
	it("continues from the committed end across reopen and refuses reinitialization", () => {
		const store = openStore();
		initializeArtifactIdControl(store, 15n);
		expect(reserveArtifactIds(store, 4)).toBe(15);
		store.close();
		const reopened = openStore(store.dir);
		expect(() => initializeArtifactIdControl(reopened, 0n)).toThrow("artifact_id_control_not_empty");
		expect(reserveArtifactIds(reopened, 2)).toBe(19);
	});

	it("keeps standalone AID1 bytes unchanged and preserves the generation after reservation CAS", async () => {
		const standalone = openStore();
		initializeArtifactIdControl(standalone, 4n);
		const standaloneBytes = Buffer.from(await Bun.file(path.join(standalone.dir, "next-id")).bytes());
		expect(standaloneBytes.length).toBe(44);
		expect(standaloneBytes.subarray(0, 4).toString()).toBe("AID1");
		expect(standaloneBytes.subarray(12)).toEqual(
			crypto.createHash("sha256").update(standaloneBytes.subarray(0, 12)).digest(),
		);
		expect(inspectArtifactIdControl(standalone)).toBe(4n);
		expect(reserveArtifactIds(standalone, 2)).toBe(4);
		expect(inspectArtifactIdControl(openStore(standalone.dir))).toBe(6n);

		const generation = crypto.randomUUID();
		const otherGeneration = crypto.randomUUID();
		const store = openStore();
		initializeArtifactIdControl(store, 7n, generation);
		expect(inspectArtifactIdControl(store, generation)).toBe(7n);
		expect(reserveArtifactIds(store, 3, generation)).toBe(7);
		const file = path.join(store.dir, "next-id");
		const reservedBytes = Buffer.from(await Bun.file(file).bytes());
		expect(reservedBytes.length).toBe(44);
		expect(reservedBytes.subarray(0, 4).toString()).toBe("AID2");
		expect(reservedBytes.readBigUInt64BE(4)).toBe(10n);
		expect(reservedBytes.subarray(12)).not.toEqual(
			crypto.createHash("sha256").update(reservedBytes.subarray(0, 12)).digest(),
		);
		expect(inspectArtifactIdControl(openStore(store.dir), generation)).toBe(10n);
		expect(() => inspectArtifactIdControl(store, otherGeneration)).toThrow("artifact_id_control_corrupt");
		expect(() => reserveArtifactIds(store, 2, otherGeneration)).toThrow("artifact_id_control_corrupt");
		expect(Buffer.from(await Bun.file(file).bytes())).toEqual(reservedBytes);
		expect(reserveArtifactIds(openStore(store.dir), 4, generation)).toBe(10);
		const resumedBytes = Buffer.from(await Bun.file(file).bytes());
		expect(resumedBytes.subarray(0, 4).toString()).toBe("AID2");
		expect(resumedBytes.readBigUInt64BE(4)).toBe(14n);
		expect(inspectArtifactIdControl(openStore(store.dir), generation)).toBe(14n);
	});

	it("refuses transplanted standalone and other-generation records without writing", async () => {
		const generation = crypto.randomUUID();
		const otherGeneration = crypto.randomUUID();
		const standalone = openStore();
		initializeArtifactIdControl(standalone, 11n);
		const standaloneBytes = Buffer.from(await Bun.file(path.join(standalone.dir, "next-id")).bytes());
		const other = openStore();
		initializeArtifactIdControl(other, 21n, otherGeneration);
		expect(reserveArtifactIds(other, 2, otherGeneration)).toBe(21);
		const otherBytes = Buffer.from(await Bun.file(path.join(other.dir, "next-id")).bytes());

		for (const bytes of [standaloneBytes, otherBytes]) {
			const store = openStore();
			initializeArtifactIdControl(store, 3n, generation);
			const file = path.join(store.dir, "next-id");
			await Bun.write(file, bytes);
			const before = fs.statSync(file, { bigint: true });
			const replace = vi.spyOn(store, "replaceExpected");
			expect(() => inspectArtifactIdControl(store, generation)).toThrow("artifact_id_control_corrupt");
			expect(() => reserveArtifactIds(store, 1, generation)).toThrow("artifact_id_control_corrupt");
			expect(replace).not.toHaveBeenCalled();
			expect(Buffer.from(await Bun.file(file).bytes())).toEqual(bytes);
			expect(fs.statSync(file, { bigint: true })).toMatchObject({
				ino: before.ino,
				size: before.size,
				mtimeNs: before.mtimeNs,
				ctimeNs: before.ctimeNs,
			});
		}

		const rejectedStandalone = openStore();
		initializeArtifactIdControl(rejectedStandalone, 4n);
		const rejectedFile = path.join(rejectedStandalone.dir, "next-id");
		await Bun.write(rejectedFile, otherBytes);
		const replace = vi.spyOn(rejectedStandalone, "replaceExpected");
		expect(() => inspectArtifactIdControl(rejectedStandalone)).toThrow("artifact_id_control_corrupt");
		expect(() => reserveArtifactIds(rejectedStandalone, 1)).toThrow("artifact_id_control_corrupt");
		expect(replace).not.toHaveBeenCalled();
		expect(Buffer.from(await Bun.file(rejectedFile).bytes())).toEqual(otherBytes);
	});

	it("never infers a starting ID from other files or repairs a missing counter", () => {
		const store = openStore();
		store.publishNoReplaceSync("99", Buffer.from("other"));
		expect(() => initializeArtifactIdControl(store, 0n)).toThrow("artifact_id_control_not_empty");
		expect(() => reserveArtifactIds(store, 1)).toThrow("artifact_id_control_missing");
		expect(fs.readdirSync(store.dir)).toEqual(["99"]);
	});

	it("rejects invalid inputs without advancing and persists the exhausted sentinel", () => {
		const store = openStore();
		for (const id of [-1n, exhausted + 1n]) expect(() => initializeArtifactIdControl(store, id)).toThrow(RangeError);
		expect(() => initializeArtifactIdControl(store, 0n, "")).toThrow("invalid_artifact_id_generation");
		expect(fs.readdirSync(store.dir)).toEqual([]);
		initializeArtifactIdControl(store, 0n);
		expect(() => inspectArtifactIdControl(store, "")).toThrow("invalid_artifact_id_generation");
		expect(() => reserveArtifactIds(store, 1, "")).toThrow("invalid_artifact_id_generation");
		for (const count of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => reserveArtifactIds(store, count)).toThrow("invalid_artifact_id_count");
		}
		expect(reserveArtifactIds(store, Number.MAX_SAFE_INTEGER)).toBe(0);
		expect(() => reserveArtifactIds(store, 2)).toThrow("artifact_id_exhausted");
		expect(reserveArtifactIds(store, 1)).toBe(Number.MAX_SAFE_INTEGER);
		expect(() => reserveArtifactIds(openStore(store.dir), 1)).toThrow("artifact_id_exhausted");
		const full = openStore();
		initializeArtifactIdControl(full, exhausted);
		expect(() => reserveArtifactIds(full, 1)).toThrow("artifact_id_exhausted");
	});

	it("rejects damaged, oversized, noncanonical and out-of-range records without replacement", async () => {
		const store = openStore();
		initializeArtifactIdControl(store, 12n);
		const file = path.join(store.dir, "next-id");
		const original = Buffer.from(await Bun.file(file).arrayBuffer());
		const damaged = Buffer.from(original);
		damaged.writeBigUInt64BE(0n, 4);
		const malformed = [original.subarray(0, 43), Buffer.alloc(45), damaged];
		for (const [version, next] of [
			["AID2", 1n],
			["AID1", exhausted + 1n],
		] as const) {
			const payload = Buffer.alloc(12);
			payload.write(version);
			payload.writeBigUInt64BE(next, 4);
			malformed.push(Buffer.concat([payload, crypto.createHash("sha256").update(payload).digest()]));
		}
		for (const bytes of malformed) {
			await Bun.write(file, bytes);
			const reason = bytes.length > 44 ? "artifact_capacity_exceeded" : "artifact_id_control_corrupt";
			expect(() => reserveArtifactIds(store, 1)).toThrow(reason);
			expect(Buffer.from(await Bun.file(file).arrayBuffer())).toEqual(bytes);
		}
	});

	it("refuses links and insecure file or directory permissions without repair", () => {
		const store = openStore();
		initializeArtifactIdControl(store, 3n);
		const file = path.join(store.dir, "next-id");
		const alias = path.join(store.dir, "alias");
		fs.linkSync(file, alias);
		expect(() => reserveArtifactIds(store, 1)).toThrow();
		fs.unlinkSync(file);
		fs.symlinkSync(alias, file);
		expect(() => reserveArtifactIds(store, 1)).toThrow();
		fs.unlinkSync(file);
		fs.renameSync(alias, file);
		for (const [target, mode] of [
			[file, 0o644],
			[store.dir, 0o755],
		] as const) {
			fs.chmodSync(target, mode);
			expect(() => reserveArtifactIds(store, 1)).toThrow();
			expect(fs.statSync(target).mode & 0o777).toBe(mode);
			fs.chmodSync(target, target === file ? 0o600 : 0o700);
		}
		expect(reserveArtifactIds(store, 1)).toBe(3);
	});

	it("rejects growth before allocating the CAS recapture", () => {
		const store = openStore();
		initializeArtifactIdControl(store, 3n);
		const file = path.join(store.dir, "next-id");
		const replace = store.replaceExpected.bind(store);
		vi.spyOn(store, "replaceExpected").mockImplementationOnce((...args) => {
			fs.truncateSync(file, 1024 * 1024);
			replace(...args);
		});
		expect(() => reserveArtifactIds(store, 1)).toThrow("artifact_capacity_exceeded");
		expect(fs.statSync(file).size).toBe(1024 * 1024);
	});

	it("rejects an owner-only replacement missing the predecessor ctime", () => {
		const store = openStore();
		initializeArtifactIdControl(store, 3n);
		const replace = native.exactReplaceOwnerOnlyPath;
		vi.spyOn(native, "exactReplaceOwnerOnlyPath").mockImplementationOnce((source, destination, from, to) => {
			return replace(source, destination, from, { ...to, ctimeNs: undefined });
		});
		expect(() => reserveArtifactIds(store, 1)).toThrow("managed_replace_failed:invalid_request");
	});

	for (const target of ["file", "directory"] as const) {
		it(`refuses ${target} permission changes between recapture and native replacement`, () => {
			const store = openStore();
			initializeArtifactIdControl(store, 3n);
			const file = path.join(store.dir, "next-id");
			const before = fs.statSync(file, { bigint: true });
			const pathname = target === "file" ? file : store.dir;
			const mode = target === "file" ? 0o644 : 0o755;
			const replace = native.exactReplaceOwnerOnlyPath;
			const write = vi.spyOn(native, "exactReplaceOwnerOnlyPath").mockImplementationOnce((...args) => {
				fs.chmodSync(pathname, mode);
				return replace(...args);
			});
			expect(() => reserveArtifactIds(store, 1)).toThrow("managed_replace_failed:identity_mismatch");
			expect(write.mock.calls[0]?.[3].ctimeNs).toBe(before.ctimeNs);
			expect(fs.statSync(pathname).mode & 0o777).toBe(mode);
			expect(fs.statSync(file, { bigint: true }).ino).toBe(before.ino);
		});
	}

	it("does not advance through a read-only store", () => {
		const store = openStore();
		initializeArtifactIdControl(store, 9n);
		const root = managedDirectoryRoot(store.dir);
		const reader = new ManagedSessionDescendantStore(
			root,
			store.dir,
			undefined,
			undefined,
			undefined,
			root,
			"read-only",
		);
		stores.push(reader);
		expect(() => reserveArtifactIds(reader, 1)).toThrow("managed_store_read_only");
		expect(reserveArtifactIds(store, 1)).toBe(9);
	});

	for (const pathBacked of process.platform === "linux" ? [true, false] : [true]) {
		it(`does not reissue a competing process's block after SIGKILL at commit (pathBacked=${pathBacked})`, () => {
			const store = openStore(undefined, pathBacked);
			initializeArtifactIdControl(store, 400n);
			const replace = store.replaceExpected.bind(store);
			const write = vi.spyOn(store, "replaceExpected").mockImplementationOnce((...args) => {
				const child = Bun.spawnSync(
					[
						process.execPath,
						"--no-env-file",
						"-e",
						`
				import { ManagedSessionDescendantStore, ManagedSessionStorageTestHooks, managedDirectoryRoot } from "./managed-session-storage";
				import { reserveArtifactIds } from "./artifact-id-control";
				ManagedSessionStorageTestHooks.forcePathBacked = ${pathBacked};
				const root = process.env.CONTROL_ROOT;
				const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
				const replace = store.replaceExpected.bind(store);
				store.replaceExpected = (...args) => {
					replace(...args);
					process.kill(process.pid, "SIGKILL");
				};
				reserveArtifactIds(store, 63);`,
					],
					{
						cwd: path.join(import.meta.dir, "../src/session/internal"),
						env: { ...process.env, CONTROL_ROOT: store.dir },
						timeout: 8000,
					},
				);
				if (child.signalCode !== "SIGKILL")
					throw new Error(`unexpected child exit: ${child.exitCode} ${child.stderr.toString()}`);
				replace(...args);
			});
			expect(() => reserveArtifactIds(store, 5)).toThrow("managed_replace_identity_mismatch");
			expect(write).toHaveBeenCalledTimes(1);
			expect(reserveArtifactIds(openStore(store.dir, pathBacked), 1)).toBe(463);
		}, 15_000);
	}

	it("recovers only a dead publisher's linked counter before the first reservation read", () => {
		const childRoot = process.env.GJC_TEST_INTERRUPTED_COUNTER_ROOT;
		if (childRoot) {
			const childStore = openStore(childRoot);
			vi.spyOn(native, "exactReplaceOwnerOnlyPath").mockImplementationOnce((source, destination) => {
				// Reproduce the post-exchange namespace before native source cleanup.
				// Use a real receipt and publisher incarnation; leave both successor names.
				const temporary = `${destination}.exchange`;
				fs.linkSync(source, temporary);
				fs.renameSync(temporary, destination);
				expect(() => reserveArtifactIds(childStore, 1)).toThrow();
				expect(fs.statSync(destination).nlink).toBe(2);
				process.kill(process.pid, "SIGKILL");
				throw new Error("publisher was not terminated");
			});
			reserveArtifactIds(childStore, 11);
			throw new Error("exchange hook was not reached");
		}
		const store = openStore();
		initializeArtifactIdControl(store, 17n);
		const previous = store.readExpected("next-id");
		if (!previous) throw new Error("Missing initialized counter");
		const child = Bun.spawnSync(
			[process.execPath, "test", import.meta.path, "-t", "recovers only a dead publisher"],
			{
				env: { ...process.env, GJC_TEST_INTERRUPTED_COUNTER_ROOT: store.dir },
				timeout: 10000,
			},
		);
		if (child.signalCode !== "SIGKILL")
			throw new Error(`unexpected child exit: ${child.exitCode} ${child.stderr.toString()}`);
		const file = path.join(store.dir, "next-id");
		expect(fs.statSync(file).nlink).toBe(2);
		// A stale writer entering ordinary receipt cleanup first must leave the proof intact.
		expect(() => store.replaceExpected("next-id", previous.bytes, previous, "artifact-id-control")).toThrow();
		const unlink = native.exactUnlinkDirect;
		const interrupted: string[] = [];
		const hook = vi.spyOn(native, "exactUnlinkDirect").mockImplementation((name, expected) => {
			if (!expected.quarantineName?.startsWith(".gjc-counter-recovery-")) return unlink(name, expected);
			const target = path.join(store.dir, expected.quarantineName);
			fs.renameSync(name, target);
			interrupted.push(target);
			throw new Error("interrupted alias cleanup");
		});
		try {
			for (let i = 0; i < 2; i++) {
				expect(() => reserveArtifactIds(openStore(store.dir), 2)).toThrow("interrupted alias cleanup");
				expect(fs.statSync(file).nlink).toBe(2);
			}
		} finally {
			hook.mockRestore();
		}
		expect(new Set(interrupted).size).toBe(2);
		expect(reserveArtifactIds(openStore(store.dir), 2)).toBe(28);
		expect(fs.statSync(file).nlink).toBe(1);
		expect(reserveArtifactIds(store, 1)).toBe(30);
	}, 15000);

	it("never reaps an unreceipted link with a staging-shaped name", () => {
		const store = openStore();
		initializeArtifactIdControl(store, 4n);
		const link = path.join(store.dir, `.next-id.${crypto.randomUUID()}.replacement`);
		fs.linkSync(path.join(store.dir, "next-id"), link);
		expect(() => reserveArtifactIds(store, 1)).toThrow();
		expect(fs.statSync(link).nlink).toBe(2);
	});

	it("refuses a stale snapshot after another writer commits", () => {
		const store = openStore();
		initializeArtifactIdControl(store, 4n);
		const other = openStore(store.dir);
		const replace = store.replaceExpected.bind(store);
		const write = vi.spyOn(store, "replaceExpected").mockImplementationOnce((...args) => {
			expect(reserveArtifactIds(other, 10)).toBe(4);
			replace(...args);
		});
		expect(() => reserveArtifactIds(store, 1)).toThrow("managed_replace_identity_mismatch");
		expect(write).toHaveBeenCalledTimes(1);
		expect(reserveArtifactIds(other, 1)).toBe(14);
	});

	for (const committed of [false, true]) {
		it(`does not retry a write failure ${committed ? "after" : "before"} commit`, () => {
			const store = openStore();
			initializeArtifactIdControl(store, 8n);
			const replace = store.replaceExpected.bind(store);
			const write = vi.spyOn(store, "replaceExpected").mockImplementationOnce((...args) => {
				if (committed) replace(...args);
				throw new Error("write failure");
			});
			expect(() => reserveArtifactIds(store, 5)).toThrow("write failure");
			expect(write).toHaveBeenCalledTimes(1);
			expect(reserveArtifactIds(openStore(store.dir), 1)).toBe(committed ? 13 : 8);
		});
	}
});

describe.skipIf(process.platform !== "linux")("retained artifact ID control", () => {
	it("preserves a single candidate without link-based quarantine when atomic publication is unsupported", async () => {
		const store = openStore(undefined, false);
		const proto = native.RecoveryFsRoot.prototype;
		const ordinary = vi.spyOn(proto, "renameManagedFileNoReplace");
		const remove = vi.spyOn(proto, "removeManaged");
		const publish = vi.spyOn(proto, "renameManagedFileAtomicNoReplace").mockReturnValueOnce({
			ok: false,
			code: "atomic_unavailable",
			mutationState: "not_committed",
			durabilityState: "not_attempted",
			reason: "atomic_unavailable",
			primitive: "renameat2_noreplace",
			phase: "rename",
			diagnostic: { schemaVersion: 1, collectionState: "complete", osCode: 22 },
		});
		expect(() => initializeArtifactIdControl(store, 23n)).toThrow("atomic_unavailable");
		expect(publish).toHaveBeenCalledTimes(1);
		expect(ordinary).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
		const [candidate, destination, , , , , , digest] = publish.mock.calls[0]!;
		expect(destination).toBe("next-id");
		expect(fs.readdirSync(store.dir)).toEqual([candidate]);
		const file = path.join(store.dir, candidate);
		expect(fs.statSync(file).nlink).toBe(1);
		expect(
			crypto
				.createHash("sha256")
				.update(await Bun.file(file).bytes())
				.digest("hex"),
		).toBe(digest);
		expect(() => initializeArtifactIdControl(store, 0n)).toThrow("artifact_id_control_not_empty");
		expect(() => reserveArtifactIds(store, 1)).toThrow("artifact_id_control_missing");
	});

	for (const boundary of ["unsupported-addon", "before", "after"]) {
		it(`never exposes a second counter link at initial publication (${boundary})`, () => {
			const store = openStore(undefined, false);
			const child = Bun.spawnSync(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					`
					import { RecoveryFsRoot } from "@gajae-code/natives";
					import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
					import { initializeArtifactIdControl } from "./artifact-id-control";
					const root = process.env.CONTROL_ROOT;
					const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
					const proto = RecoveryFsRoot.prototype;
					const publish = proto.renameManagedFileAtomicNoReplace;
					const boundary = process.env.CONTROL_BOUNDARY;
					proto.renameManagedFileAtomicNoReplace = boundary === "unsupported-addon" ? undefined : function (...args) {
						if (boundary === "before") process.kill(process.pid, "SIGKILL");
						const result = publish.apply(this, args);
						if (result.ok && result.primitive === "renameat2_noreplace") process.kill(process.pid, "SIGKILL");
						throw new Error("expected successful atomic publication");
					};
					initializeArtifactIdControl(store, 23n);`,
				],
				{
					cwd: path.join(import.meta.dir, "../src/session/internal"),
					env: { ...process.env, CONTROL_ROOT: store.dir, CONTROL_BOUNDARY: boundary },
					timeout: 8000,
				},
			);
			if (boundary === "unsupported-addon") {
				expect(child.stderr.toString()).toContain("artifact_id_control_atomic_publish_unavailable");
				expect(fs.readdirSync(store.dir)).toEqual([]);
				return;
			}
			if (child.signalCode !== "SIGKILL")
				throw new Error(`unexpected child exit: ${child.exitCode} ${child.stderr}`);
			const reopened = openStore(store.dir, false);
			const names = fs.readdirSync(store.dir);
			expect(names).toHaveLength(1);
			expect(fs.statSync(path.join(store.dir, names[0]!)).nlink).toBe(1);
			expect(() => initializeArtifactIdControl(reopened, 0n)).toThrow("artifact_id_control_not_empty");
			if (boundary === "before") {
				expect(names[0]).toStartWith(".gjc-publish-");
				expect(() => reserveArtifactIds(reopened, 1)).toThrow("artifact_id_control_missing");
			} else {
				expect(names).toEqual(["next-id"]);
				expect(reserveArtifactIds(reopened, 1)).toBe(23);
			}
		}, 15_000);
	}

	it("does not retry through ordinary replacement when atomic exchange is unavailable", () => {
		const store = openStore(undefined, false);
		initializeArtifactIdControl(store, 20n);
		const ordinary = vi.spyOn(native.RecoveryFsRoot.prototype, "replaceManaged");
		const atomic = vi.spyOn(native.RecoveryFsRoot.prototype, "replaceManagedAtomicOwnerOnly").mockReturnValueOnce({
			ok: false,
			code: "atomic_unavailable",
		});
		expect(() => reserveArtifactIds(store, 5)).toThrow("artifact_id_control_atomic_replace_unavailable");
		expect(atomic).toHaveBeenCalledTimes(1);
		expect(reserveArtifactIds(store, 5)).toBe(20);
		expect(reserveArtifactIds(openStore(store.dir, false), 1)).toBe(25);
		expect(ordinary).not.toHaveBeenCalled();
	});

	it("refuses unproven aliases and oversized or insecure predecessors without rewriting them", () => {
		const store = openStore(undefined, false);
		initializeArtifactIdControl(store, 19n);
		const file = path.join(store.dir, "next-id");
		const alias = path.join(store.dir, ".next-id.unowned.replacement");
		const old = fs.statSync(file, { bigint: true });
		fs.linkSync(file, alias);
		expect(() => reserveArtifactIds(store, 1)).toThrow();
		expect(fs.statSync(alias, { bigint: true }).nlink).toBe(2n);
		fs.unlinkSync(alias);
		fs.chmodSync(file, 0o644);
		expect(() => reserveArtifactIds(store, 1)).toThrow();
		expect(fs.statSync(file).mode & 0o777).toBe(0o644);
		fs.chmodSync(file, 0o600);
		fs.truncateSync(file, 1024 * 1024);
		expect(() => reserveArtifactIds(store, 1)).toThrow("artifact_capacity_exceeded");
		expect(fs.statSync(file, { bigint: true })).toMatchObject({ ino: old.ino, size: 1048576n });
		fs.truncateSync(file, Number(old.size));
		expect(reserveArtifactIds(store, 1)).toBe(19);
	});
});
