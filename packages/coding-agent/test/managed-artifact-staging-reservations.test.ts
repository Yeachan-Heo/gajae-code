import { afterEach, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { canonicalDeviceId, canonicalFileId } from "../src/sdk/session-readonly/inspection";
import { ArtifactManager } from "../src/session/artifacts";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

afterEach(async () => {
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "artifact-reservations-")));
	roots.push(root);
	function manager() {
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), path.join(root, "artifacts"));
		stores.push(store);
		return new ArtifactManager(store);
	}
	const parent = manager();
	const store = parent.getManagedStore()!;
	const staged = await parent.createAttemptStaging("candidate");
	stores.push(staged.getManagedStore()!);
	await staged.save("candidate", "bash");
	await staged.allocatePath("read");
	const beforePublish = vi.fn(() => {});
	return { parent, store, staged, manager, beforePublish };
}

for (const managed of [true, false]) {
	it(`refuses to roll back a byte-identical successor and still removes owned siblings (${managed ? "managed" : "path"})`, async () => {
		const { parent, staged } = await fixture();
		const publisher = managed ? parent : new ArtifactManager(path.join(parent.dir, "explicit"));
		const attempt = managed ? staged : await publisher.createAttemptStaging("candidate");
		if (!managed) await attempt.save("candidate", "bash");
		await attempt.replaceNamed("worker.md", "sibling");
		await publisher.commitAttemptStaging(attempt, "candidate");
		const target = path.join(publisher.dir, "0.bash.log");
		await fs.rename(target, `${target}.old`);
		await fs.writeFile(target, "candidate", { mode: 0o600 });
		const successor = await fs.lstat(target, { bigint: true });
		await expect(publisher.rollbackLastAttemptCommit(attempt)).rejects.toThrow(
			"Failed to roll back published artifacts: 0.bash.log",
		);
		expect((await fs.lstat(target, { bigint: true })).ino).toBe(successor.ino);
		expect(await Bun.file(target).text()).toBe("candidate");
		expect(await Bun.file(`${target}.old`).text()).toBe("candidate");
		expect(await Bun.file(path.join(publisher.dir, "worker.md")).exists()).toBe(false);
		expect(await Bun.file(path.join(publisher.dir, ".artifact-id-0")).exists()).toBe(true);
	});

	it(`refuses in-place replacement before deferred rollback (${managed ? "managed" : "path"})`, async () => {
		const { parent, staged } = await fixture();
		const publisher = managed ? parent : new ArtifactManager(path.join(parent.dir, "explicit"));
		const attempt = managed ? staged : await publisher.createAttemptStaging("candidate");
		if (!managed) await attempt.save("candidate", "bash");
		await publisher.commitAttemptStaging(attempt, "candidate");
		const target = path.join(publisher.dir, "0.bash.log");
		await fs.writeFile(target, "successor");
		await expect(publisher.rollbackLastAttemptCommit(attempt)).rejects.toThrow("0.bash.log");
		expect(await Bun.file(target).text()).toBe("successor");
	});

	it(`refuses to publish or discard inherited named files (${managed ? "managed" : "path"})`, async () => {
		const { parent, staged, manager } = await fixture();
		const root = managed ? parent : new ArtifactManager(path.join(parent.dir, "explicit"));
		const owner = managed ? staged : await root.createAttemptStaging("candidate");
		await owner.replaceNamed("worker.md", "prior owner");
		const peer = managed ? manager() : new ArtifactManager(root.dir);
		await expect(peer.createAttemptStaging("candidate")).rejects.toThrow("unmapped_staged_artifact");
		expect(await Bun.file(path.join(owner.dir, "worker.md")).text()).toBe("prior owner");
		expect(await Bun.file(path.join(root.dir, "worker.md")).exists()).toBe(false);
	});
}

for (const replace of [false, true]) {
	it.skipIf(process.platform === "win32")(
		`accounts for both publications when the second directory sync fails (replace=${replace})`,
		async () => {
			const { parent } = await fixture();
			const publisher = new ArtifactManager(path.join(parent.dir, "explicit"));
			const attempt = await publisher.createAttemptStaging("candidate");
			await attempt.replaceNamed("one.md", "one");
			await attempt.replaceNamed("two.md", "two");
			const open = fs.open;
			const failure = Object.assign(new Error("directory sync failed"), { code: "EIO" });
			const published: string[] = [];
			const remove = vi.spyOn(publisher, "removeNamedBestEffort");
			const injection = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
				const handle = await open(...args);
				if (args[0] === publisher.dir && args[1] === (fsSync.constants.O_RDONLY | fsSync.constants.O_DIRECTORY)) {
					const name = ["one.md", "two.md"].find(
						file => !published.includes(file) && fsSync.existsSync(path.join(publisher.dir, file)),
					);
					if (name) published.push(name);
					if (name && published.length === 2) {
						handle.sync = async () => {
							const target = path.join(publisher.dir, name);
							if (replace) {
								await fs.rename(target, `${target}.old`);
								await fs.writeFile(target, "foreign", { mode: 0o600 });
							}
							throw failure;
						};
					}
				}
				return handle;
			});
			try {
				const error = await publisher.commitAttemptStaging(attempt, "candidate").catch((cause: unknown) => cause);
				expect(published).toHaveLength(2);
				expect(remove.mock.calls.map(([name]) => name)).toEqual([published[1], published[0]]);
				expect(await Bun.file(path.join(publisher.dir, published[0]!)).exists()).toBe(false);
				const second = Bun.file(path.join(publisher.dir, published[1]!));
				if (replace) {
					expect(error).toBeInstanceOf(AggregateError);
					const { errors } = error as AggregateError;
					expect(errors[0]).toBe(failure);
					expect(errors[1].message).toBe(`Failed to roll back published artifacts: ${published[1]}`);
					expect(await second.text()).toBe("foreign");
				} else {
					expect(error).toBe(failure);
					expect(await second.exists()).toBe(false);
				}
			} finally {
				injection.mockRestore();
				remove.mockRestore();
			}
		},
	);
}

it.skipIf(process.platform !== "linux")(
	"reports a retained publication when the root binding changes after rename",
	async () => {
		const { parent, staged } = await fixture();
		const detached = `${parent.dir}.old`;
		const rename = native.RecoveryFsRoot.prototype.renameManagedFileNoReplace;
		const injection = vi
			.spyOn(native.RecoveryFsRoot.prototype, "renameManagedFileNoReplace")
			.mockImplementation(function (this: native.RecoveryFsRoot, ...args: Parameters<typeof rename>) {
				const result = rename.apply(this, args);
				if (result.ok && args[1] === "0.bash.log") {
					fsSync.renameSync(parent.dir, detached);
					fsSync.mkdirSync(parent.dir, { mode: 0o700 });
					fsSync.writeFileSync(path.join(parent.dir, args[1]), "foreign", { mode: 0o600 });
				}
				return result;
			});
		try {
			const error = await parent.commitAttemptStaging(staged, "candidate").catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(AggregateError);
			const { errors } = error as AggregateError;
			expect(errors[0].message).toBe("Managed descendant root binding changed");
			expect(errors[1].message).toBe("Failed to roll back published artifacts: 0.bash.log");
			expect(await Bun.file(path.join(parent.dir, "0.bash.log")).text()).toBe("foreign");
			expect(await Bun.file(path.join(detached, "0.bash.log")).text()).toBe("candidate");
		} finally {
			injection.mockRestore();
		}
	},
);

it("does not adopt a replacement while compensating a partial publication", async () => {
	const { parent, staged, store } = await fixture();
	await staged.save("next", "read");
	const publish = store.publishNoReplace.bind(store);
	let first: string | undefined;
	const injection = vi.spyOn(store, "publishNoReplace").mockImplementation(async (name, bytes, onPublished) => {
		if (name.startsWith(".artifact-id-")) return publish(name, bytes, onPublished);
		if (first) {
			await fs.rename(first, `${first}.old`);
			await fs.writeFile(first, "foreign", { mode: 0o600 });
			throw new Error("injected failure");
		}
		first = path.join(parent.dir, name);
		await publish(name, bytes, onPublished);
	});
	try {
		await expect(parent.commitAttemptStaging(staged, "candidate")).rejects.toThrow("rollback left artifacts behind");
		expect(await Bun.file(first!).text()).toBe("foreign");
	} finally {
		injection.mockRestore();
	}
});

it("does not give a retired attempt deletion rights over a new attempt at its old path", async () => {
	const { parent } = await fixture();
	const explicit = new ArtifactManager(path.join(parent.dir, "explicit"));
	const first = await explicit.createAttemptStaging("candidate");
	await first.replaceNamed("worker.md", "first");
	await explicit.commitAttemptStaging(first, "candidate");
	explicit.finalizeLastAttemptCommit(first);
	const second = await explicit.createAttemptStaging("candidate");
	await second.replaceNamed("worker.md", "second");
	expect(await first.removeNamedBestEffort("worker.md")).toBe(false);
	await first.discardAttemptStaging();
	expect(await Bun.file(path.join(second.dir, "worker.md")).text()).toBe("second");
});

it("preserves the first failed discard instead of reporting success with staging still present", async () => {
	const { parent } = await fixture();
	const attempt = await new ArtifactManager(path.join(parent.dir, "explicit")).createAttemptStaging("candidate");
	await attempt.replaceNamed("worker.md", "preserved");
	const error = Object.assign(new Error("removal denied"), { code: "EACCES" });
	const remove = vi.spyOn(native, "exactUnlink").mockImplementationOnce(() => {
		throw error;
	});
	try {
		await expect(attempt.discardAttemptStaging()).rejects.toBe(error);
		await expect(attempt.discardAttemptStaging()).rejects.toBe(error);
		expect(remove).toHaveBeenCalledTimes(1);
		expect(await Bun.file(path.join(attempt.dir, "worker.md")).text()).toBe("preserved");
	} finally {
		remove.mockRestore();
	}
});

it("rejects a foreign issuer even when the parent directory and attempt ID match", async () => {
	const { parent, staged, manager, beforePublish } = await fixture();
	const peer = manager();
	await expect(peer.commitAttemptStaging(staged, "candidate", { beforePublish })).rejects.toThrow(
		"Artifact staging ownership mismatch",
	);
	expect(beforePublish).not.toHaveBeenCalled();
	const mapping = await parent.commitAttemptStaging(staged, "candidate");
	await peer.rollbackLastAttemptCommit(staged);
	expect(await parent.readRange(mapping.get("0")!)).toBe("candidate");
	await parent.rollbackLastAttemptCommit(staged);
	expect(await parent.exists("0")).toBe(false);
});

// A path-backed native detach can leave its exact quarantine name busy. Model
// recovery taking custody before testing a second generation under the same ID.
async function transferPendingCleanup(parent: ArtifactManager, first: ArtifactManager) {
	const pending = `${first.dir}.removing`;
	if (!(await fs.readdir(path.dirname(pending))).includes(path.basename(pending))) return;
	await expect(parent.createAttemptStaging(first.getAttemptId()!)).rejects.toThrow("artifact_attempt_cleanup_pending");
	await fs.rename(pending, `${pending}.recovered`);
}

for (const managed of [true, false]) {
	it(`issues an empty root once and isolates a rejected successor (${managed ? "managed" : "path"})`, async () => {
		const { parent, manager } = await fixture();
		const root = managed ? parent : new ArtifactManager(path.join(parent.dir, "explicit"));
		const peer = managed ? manager() : new ArtifactManager(root.dir);
		const first = await root.createAttemptStaging("empty");
		if (managed) stores.push(first.getManagedStore()!);
		await expect(root.createAttemptStaging("empty")).rejects.toThrow("unmapped_staged_artifact");
		await expect(peer.createAttemptStaging("empty")).rejects.toThrow("unmapped_staged_artifact");
		await first.replaceNamed("worker.md", "owner");
		await first.save("first", "bash");
		const publishing = root.commitAttemptStaging(first, "empty");
		await expect(first.discardAttemptStaging()).rejects.toThrow("artifact_attempt_already_claimed");
		await publishing;
		if (managed) await transferPendingCleanup(root, first);
		const second = await root.createAttemptStaging("empty");
		if (managed) stores.push(second.getManagedStore()!);
		await second.replaceNamed("worker.md", "successor");
		await expect(root.commitAttemptStaging(second, "empty")).rejects.toThrow("artifact_attempt_already_claimed");
		await expect(root.commitAttemptStaging(first, "empty")).rejects.toThrow("artifact_attempt_already_claimed");
		const discard = async (attempt: ArtifactManager) =>
			attempt.discardAttemptStaging().catch(error => {
				if (!managed || !(error instanceof Error) || error.message !== "cleanup_pending") throw error;
			});
		await discard(first);
		expect(await Bun.file(path.join(second.dir, "worker.md")).text()).toBe("successor");
		await root.rollbackLastAttemptCommit(second);
		await discard(second);
		expect(await fs.lstat(second.dir).catch(error => error.code)).toBe("ENOENT");
		expect(await Bun.file(path.join(root.dir, "worker.md")).text()).toBe("owner");
		expect(await root.readRange("0")).toBe("first");
		await root.rollbackLastAttemptCommit(first);
		expect(await root.exists("0")).toBe(false);
		expect(await Bun.file(path.join(root.dir, "worker.md")).exists()).toBe(false);
	});
}

it("excludes reentrant and repeated commits before another mapping can be issued", async () => {
	const { parent, staged, beforePublish } = await fixture();
	await parent.commitAttemptStaging(staged, "candidate", {
		beforePublish: async () => {
			await expect(parent.commitAttemptStaging(staged, "candidate", { beforePublish })).rejects.toThrow(
				"artifact_attempt_already_claimed",
			);
		},
	});
	parent.finalizeLastAttemptCommit(staged);
	await expect(staged.save("again", "bash")).rejects.toThrow("artifact_attempt_retired");
	expect(() => staged.allocateId()).toThrow("artifact_attempt_retired");
	await expect(parent.commitAttemptStaging(staged, "candidate", { beforePublish })).rejects.toThrow(
		"artifact_attempt_already_claimed",
	);
	expect(beforePublish).not.toHaveBeenCalled();
	await parent.rollbackLastAttemptCommit(staged);
	expect(await parent.readRange("0")).toBe("candidate");
	expect(await parent.save("next", "tool")).toBe("2");
});

it("never releases a deferred publication on a failed same-ID attempt's rollback or finalize", async () => {
	const { parent, staged, beforePublish } = await fixture();
	await parent.commitAttemptStaging(staged, "candidate");
	await transferPendingCleanup(parent, staged);
	const other = await parent.createAttemptStaging("candidate");
	stores.push(other.getManagedStore()!);
	await other.save("second", "tool");
	await expect(parent.commitAttemptStaging(other, "candidate", { beforePublish })).rejects.toThrow(
		"artifact_attempt_already_claimed",
	);
	expect(beforePublish).not.toHaveBeenCalled();
	await parent.rollbackLastAttemptCommit(other);
	parent.finalizeLastAttemptCommit(other);
	expect(await parent.readRange("0")).toBe("candidate");
	await parent.rollbackLastAttemptCommit(staged);
	expect(await parent.exists("0")).toBe(false);
	expect(await other.readRange("0")).toBe("second");
});

it("claims the whole mapping, including an unpublished ID, before a stale peer can save another tool", async () => {
	const { parent, store, staged, manager } = await fixture();
	const peer = manager();
	await peer.replaceNamed("draft.txt", "prime the peer scan");
	const mapping = await parent.commitAttemptStaging(staged, "candidate", {
		beforePublish: async ids => {
			expect([...ids.values()]).toEqual(["0", "1"]);
			expect(store.readExpected(".artifact-id-0")).not.toBeNull();
			expect(store.readExpected(".artifact-id-1")).not.toBeNull();
			expect(await peer.save("peer", "read")).toBe("2");
		},
	});
	expect(await parent.readRange(mapping.get("0")!)).toBe("candidate");
	await parent.rollbackLastAttemptCommit(staged);
	expect(await peer.readRange("2")).toBe("peer");
	expect(await parent.exists("0")).toBe(false);
});

it("races a fresh ordinary writer against a fresh staging parent without sharing numeric IDs", async () => {
	const { parent, staged, manager } = await fixture();
	const peer = manager();
	const [mapping, saved] = await Promise.all([
		parent.commitAttemptStaging(staged, "candidate"),
		peer.save("peer", "read"),
	]);
	expect([...mapping.values()]).not.toContain(saved);
	expect(Number(mapping.get("1"))).toBe(Number(mapping.get("0")) + 1);
	expect(await peer.readRange(saved)).toBe("peer");
	expect(await peer.readRange(mapping.get("0")!)).toBe("candidate");
});

it("advances past the whole candidate block before yielding on its first claim", async () => {
	const { parent, staged, store } = await fixture();
	const publish = store.publishNoReplace.bind(store);
	const spy = vi.spyOn(store, "publishNoReplace").mockImplementationOnce(async (name, bytes) => {
		expect(name).toBe(".artifact-id-0");
		expect(parent.allocateId()).toBe(2);
		await publish(name, bytes);
	});
	try {
		const mapping = await parent.commitAttemptStaging(staged, "candidate");
		expect([...mapping.values()]).toEqual(["0", "1"]);
	} finally {
		spy.mockRestore();
	}
});

it("keeps a partial prefix and skips the unclaimed suffix on a middle conflict", async () => {
	const { parent, staged, store, manager, beforePublish } = await fixture();
	await staged.allocatePath("tool");
	await parent.replaceNamed("draft.txt", "prime parent scan");
	await store.publishNoReplace(".artifact-id-1", Buffer.from("peer"));
	const mapping = await parent.commitAttemptStaging(staged, "candidate", { beforePublish });
	expect(beforePublish).toHaveBeenCalledTimes(1);
	expect([...mapping.values()]).toEqual(["3", "4", "5"]);
	expect(store.readExpected(".artifact-id-0")).not.toBeNull();
	expect(await fs.readFile(path.join(parent.dir, ".artifact-id-1"), "utf8")).toBe("peer");
	expect(store.readExpected(".artifact-id-2")).toBeNull();
	await parent.rollbackLastAttemptCommit(staged);
	expect(await manager().save("resumed", "read")).toBe("6");
});

it("propagates claim I/O failure before remapping and never rewinds the in-memory block", async () => {
	const { parent, staged, store, beforePublish } = await fixture();
	const publish = store.publishNoReplace.bind(store);
	const failure = new Error("claim write failed");
	const spy = vi.spyOn(store, "publishNoReplace").mockImplementation(async (name, bytes) => {
		if (name === ".artifact-id-1") throw failure;
		await publish(name, bytes);
	});
	try {
		await expect(parent.commitAttemptStaging(staged, "candidate", { beforePublish })).rejects.toBe(failure);
		expect(beforePublish).not.toHaveBeenCalled();
		expect(store.readExpected(".artifact-id-0")).not.toBeNull();
		expect(await parent.exists("0")).toBe(false);
	} finally {
		spy.mockRestore();
	}
	expect(await parent.save("next", "read")).toBe("2");
});

it("bounds retries under continuous claim conflicts without remapping", async () => {
	const { parent, staged, store, beforePublish } = await fixture();
	const spy = vi.spyOn(store, "publishNoReplace").mockImplementation(async () => {
		throw new Error("destination_conflict");
	});
	try {
		await expect(parent.commitAttemptStaging(staged, "candidate", { beforePublish })).rejects.toThrow(
			"artifact_id_claim_limit_exceeded",
		);
		expect(spy).toHaveBeenCalledTimes(64);
		expect(beforePublish).not.toHaveBeenCalled();
	} finally {
		spy.mockRestore();
	}
	expect(parent.allocateId()).toBe(128);
});

it("accepts signed Windows device ids for path-backed staged artifact writes", async () => {
	const { parent } = await fixture();
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	const lstatSync = fsSync.lstatSync.bind(fsSync);
	const explicitRoot = path.join(parent.dir, "signed-win");
	const resolvedExplicit = path.resolve(explicitRoot);
	const lstat = vi.spyOn(fsSync, "lstatSync").mockImplementation(((
		target: fsSync.PathLike,
		options?: fsSync.StatSyncOptions,
	) => {
		const stat = lstatSync(target, options) as fsSync.BigIntStats | undefined;
		if (!stat || typeof stat.dev !== "bigint" || !stat.isDirectory()) return stat;
		const resolved = path.resolve(String(target));
		if (resolved !== resolvedExplicit && !resolved.startsWith(`${resolvedExplicit}${path.sep}`)) return stat;
		return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: -1n }) as fsSync.BigIntStats;
	}) as typeof fsSync.lstatSync);
	const applySecurity = vi.spyOn(native, "applyOwnerOnlyPathSecurity").mockReturnValue({ ok: true });
	const verifySecurity = vi.spyOn(native, "verifyOwnerOnlyPathSecurity").mockReturnValue({ ok: true });
	const canonicalIdentity = vi.spyOn(native, "canonicalExistingDirectoryIdentity").mockImplementation(pathname => {
		const stat = fsSync.lstatSync(String(pathname), { bigint: true }) as fsSync.BigIntStats;
		return {
			ok: true,
			platform: "win32",
			canonicalPath: "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\signed-win",
			dev: BigInt.asUintN(32, stat.dev).toString(),
			ino: stat.ino.toString(),
		};
	});
	try {
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		const manager = new ArtifactManager(explicitRoot);
		const staging = await manager.createAttemptStaging("candidate");
		await staging.replaceNamed("worker.md", "payload");
		expect(await Bun.file(path.join(staging.dir, "worker.md")).text()).toBe("payload");
	} finally {
		if (platform) Object.defineProperty(process, "platform", platform);
		canonicalIdentity.mockRestore();
		lstat.mockRestore();
		applySecurity.mockRestore();
		verifySecurity.mockRestore();
	}
});

it("preserves captured ReFS identity for path-backed staging publication", async () => {
	const { parent } = await fixture();
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	const explicitRoot = path.join(parent.dir, "refs-win");
	const fileId = "0123456789abcdef0123456789abcdef";
	const volumeGuid = "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}";
	const applySecurity = vi.spyOn(native, "applyOwnerOnlyPathSecurity").mockReturnValue({ ok: true });
	const verifySecurity = vi.spyOn(native, "verifyOwnerOnlyPathSecurity").mockReturnValue({ ok: true });
	const canonicalIdentity = vi.spyOn(native, "canonicalExistingDirectoryIdentity").mockImplementation(pathname => {
		const stat = fsSync.lstatSync(String(pathname), { bigint: true }) as fsSync.BigIntStats;
		return {
			ok: true,
			platform: "win32",
			canonicalPath: `${volumeGuid}\\refs-win`,
			dev: canonicalDeviceId(stat.dev, "win32").toString(),
			ino: canonicalFileId(stat.ino).toString(),
			fileId,
			fileSystem: "ReFS",
		};
	});
	try {
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		const manager = new ArtifactManager(explicitRoot);
		const staging = await manager.createAttemptStaging("candidate");
		await staging.save("refs candidate", "bash");
		expect(await Bun.file(path.join(staging.dir, "0.bash.log")).text()).toBe("refs candidate");
	} finally {
		if (platform) Object.defineProperty(process, "platform", platform);
		canonicalIdentity.mockRestore();
		applySecurity.mockRestore();
		verifySecurity.mockRestore();
	}
});

it("rejects an overflowing block before claiming its safe prefix and permits the last single ID", async () => {
	const { parent, staged, store, beforePublish } = await fixture();
	const max = Number.MAX_SAFE_INTEGER;
	await store.publishNoReplace(`.artifact-id-${max - 1}`, new Uint8Array());
	await expect(parent.commitAttemptStaging(staged, "candidate", { beforePublish })).rejects.toThrow(
		"artifact_id_out_of_range",
	);
	expect(beforePublish).not.toHaveBeenCalled();
	expect(store.readExpected(`.artifact-id-${max}`)).toBeNull();
	expect(parent.allocateId()).toBe(max);
	await expect(parent.save("exhausted", "tool")).rejects.toThrow("artifact_id_out_of_range");
});
