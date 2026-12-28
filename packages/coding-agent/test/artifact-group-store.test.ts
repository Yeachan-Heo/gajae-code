import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RecoveryFsRoot } from "@gajae-code/natives";
import { ArtifactManager } from "../src/session/artifacts";
import {
	ArtifactGroupPublicationError,
	inspectArtifactGroupState,
	publishArtifactGroup,
	readCommittedArtifact,
} from "../src/session/internal/artifact-group-store";
import { createArtifactNamespace, openArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const stores: ManagedSessionDescendantStore[] = [];
const first = { tool: "bash", bytes: Buffer.from("left") };
const second = { tool: "ssh", bytes: Buffer.from("right") };
async function setup() {
	const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "group-store-")));
	const parent = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(parent);
	const binding = await createArtifactNamespace(parent);
	const shard = path.join(binding.payload.canonicalPath, "+0.shards/00/00/00/00/00/00");
	return { parent, binding, shard };
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const parent of stores.splice(0)) {
		parent.close();
		await fsp.rm(parent.dir, { recursive: true, force: true });
	}
});

describe.skipIf(process.platform !== "linux")("offline committed artifact groups", () => {
	for (const groupFirst of [false, true]) {
		it(`keeps flat shards files alongside the reserved group root (groupFirst=${groupFirst})`, async () => {
			const { parent, binding } = await setup();
			const manager = ArtifactManager.openNamespaceManager(parent, binding);
			const payload = binding.payload.canonicalPath;
			try {
				if (groupFirst) expect(publishArtifactGroup(parent, binding, [first]).start).toBe(0);
				await manager.publishNamedNoReplace("shards", first.bytes);
				await manager.publishNamedNoReplace("shards.log", second.bytes);
				const shardsBefore = await fsp.stat(path.join(payload, "shards"), { bigint: true });
				const shardsLogBefore = await fsp.stat(path.join(payload, "shards.log"), { bigint: true });
				for (const reserved of ["0.shards", "0.SHARDS"]) {
					await expect(manager.publishNamedNoReplace(reserved, first.bytes)).rejects.toThrow(
						"artifact_namespace_reserved_name",
					);
					await expect(manager.replaceNamed(reserved, "flat")).rejects.toThrow("artifact_namespace_reserved_name");
				}
				for (const reserved of ["+0.shards", "+0.SHARDS"]) {
					await expect(manager.publishNamedNoReplace(reserved, first.bytes)).rejects.toThrow(
						"Unsafe named artifact",
					);
					await expect(manager.replaceNamed(reserved, "flat")).rejects.toThrow("Unsafe named artifact");
				}
				const id = await manager.save("flat", "bash");
				expect(id).toBe(groupFirst ? "1" : "0");
				if (!groupFirst) expect(publishArtifactGroup(parent, binding, [first]).start).toBe(1);
				expect(readCommittedArtifact(parent, binding, groupFirst ? 0 : 1)?.bytes).toEqual(first.bytes);
				expect(await manager.readRange(id)).toBe("flat");
				expect(await Bun.file(path.join(payload, "shards")).text()).toBe("left");
				expect(await Bun.file(path.join(payload, "shards.log")).text()).toBe("right");
				expect((await fsp.stat(path.join(payload, "shards"), { bigint: true })).ino).toBe(shardsBefore.ino);
				expect((await fsp.stat(path.join(payload, "shards.log"), { bigint: true })).ino).toBe(shardsLogBefore.ino);
			} finally {
				manager.close();
			}
		});
	}

	it("rejects negative zero independently of a live ID zero", async () => {
		const { parent, binding } = await setup();
		expect(() => readCommittedArtifact(parent, binding, -0)).toThrow("invalid_artifact_id");
		expect(readCommittedArtifact(parent, binding, 0)).toBeNull();
		publishArtifactGroup(parent, binding, [first]);
		expect(() => readCommittedArtifact(parent, binding, -0)).toThrow("invalid_artifact_id");
		expect(readCommittedArtifact(parent, binding, 0)?.bytes).toEqual(first.bytes);
	});

	it.serial("crosses shard boundaries with one visibility point and leaves mapped gaps unpopulated", async () => {
		const { parent, binding } = await setup();
		const namespace = openArtifactNamespace(parent, binding);
		try {
			expect(namespace.reserve(63)).toBe(0);
		} finally {
			namespace.close();
		}
		const store = ManagedSessionDescendantStore.prototype;
		const publish = store.publishImmutableArtifact;
		const events: string[] = [];
		vi.spyOn(store, "publishImmutableArtifact").mockImplementation(function (
			this: ManagedSessionDescendantStore,
			leaf,
			bytes,
		) {
			if (leaf === "63.commit") {
				expect(readCommittedArtifact(parent, binding, 63)).toBeNull();
				expect(readCommittedArtifact(parent, binding, 65)).toBeNull();
			}
			events.push(leaf);
			return publish.call(this, leaf, bytes);
		});
		const result = publishArtifactGroup(parent, binding, [first, null, second]);
		expect(result).toMatchObject({ start: 63, count: 3, generation: binding.generation });
		expect(events).toEqual(["63.intent", "63.body", "65.body", "63.ref", "65.ref", "63.commit"]);
		expect(readCommittedArtifact(parent, binding, 63)?.bytes).toEqual(first.bytes);
		expect(readCommittedArtifact(parent, binding, 64)).toBeNull();
		expect(readCommittedArtifact(parent, binding, 65)?.item).toMatchObject({ id: 65, tool: "ssh", untrusted: true });
	});

	it.serial("does not enumerate the payload root during exact lookup or a warm write", async () => {
		const { parent, binding } = await setup();
		publishArtifactGroup(parent, binding, [first]);
		const open = vi.spyOn(fs, "opendirSync");
		const list = vi.spyOn(fs, "readdirSync");
		expect(readCommittedArtifact(parent, binding, 0)?.bytes).toEqual(first.bytes);
		expect(readCommittedArtifact(parent, binding, 1000000000000)).toBeNull();
		expect(open).not.toHaveBeenCalled();
		expect(list).not.toHaveBeenCalled();
		expect(publishArtifactGroup(parent, binding, [second]).start).toBe(1);
		for (const [dir] of [...open.mock.calls, ...list.mock.calls]) {
			expect([parent.dir, binding.root.canonicalPath, binding.payload.canonicalPath]).not.toContain(String(dir));
		}
	});

	it.serial("refuses a stale addon before consuming a range or acquiring publication authority", async () => {
		const { parent, binding, shard } = await setup();
		const retain = vi.spyOn(ManagedSessionDescendantStore.prototype, "retainExistingSubtree");
		const prototype = RecoveryFsRoot.prototype;
		const publish = prototype.publishImmutableArtifact;
		try {
			Reflect.set(prototype, "publishImmutableArtifact", undefined);
			expect(() => publishArtifactGroup(parent, binding, [first])).toThrow(
				"artifact_anonymous_publication_unavailable",
			);
			expect(retain).not.toHaveBeenCalled();
			expect(fs.existsSync(shard)).toBe(false);
		} finally {
			Reflect.set(prototype, "publishImmutableArtifact", publish);
		}
		expect(publishArtifactGroup(parent, binding, [first]).start).toBe(0);
	});

	it.serial("does not fall back to named staging on unsupported mounts", async () => {
		const { parent, binding, shard } = await setup();
		const prototype = RecoveryFsRoot.prototype;
		const create = vi.spyOn(prototype, "createManaged");
		const publish = vi
			.spyOn(prototype, "publishImmutableArtifact")
			.mockReturnValueOnce({ ok: false, code: "atomic_unavailable" });
		expect(() => publishArtifactGroup(parent, binding, [first])).toThrow("artifact_group_unpublished");
		expect(publish).toHaveBeenCalledTimes(1);
		expect(create).not.toHaveBeenCalled();
		expect(await fsp.readdir(shard)).toEqual([]);
		expect(publishArtifactGroup(parent, binding, [first]).start).toBe(1);
	});

	it("never leaves private staging bytes on repeated immutable destination conflicts", async () => {
		const { parent, binding, shard } = await setup();
		publishArtifactGroup(parent, binding, [first]);
		const peer = path.join(shard, ".gjc-publish-unproven");
		await fsp.writeFile(peer, "keep", { mode: 0o600 });
		const peerIdentity = await fsp.stat(peer, { bigint: true });
		const body = { tool: "bash", bytes: Buffer.alloc(256 * 1024, 0x62) };
		for (let id = 1; id <= 4; id++) {
			const existing = path.join(shard, `${id}.body`);
			await fsp.writeFile(existing, "winner", { mode: 0o600 });
			const original = await fsp.stat(existing, { bigint: true });
			expect(() => publishArtifactGroup(parent, binding, [body])).toThrow("artifact_group_unpublished");
			expect((await fsp.stat(existing, { bigint: true })).ino).toBe(original.ino);
			expect(await Bun.file(existing).text()).toBe("winner");
			expect(readCommittedArtifact(parent, binding, id)).toBeNull();
		}
		expect(publishArtifactGroup(parent, binding, [second]).start).toBe(5);
		expect((await fsp.readdir(shard)).filter(name => name.startsWith(".gjc-publish-"))).toEqual([
			path.basename(peer),
		]);
		expect((await fsp.stat(peer, { bigint: true })).ino).toBe(peerIdentity.ino);
		expect(await Bun.file(peer).text()).toBe("keep");
	});

	it("refuses the same body bytes on a replacement inode and rejects an aliased reference", async () => {
		const { parent, binding, shard } = await setup();
		publishArtifactGroup(parent, binding, [first, second]);
		const body = path.join(shard, "0.body");
		await fsp.rename(body, `${body}.prior`);
		await fsp.copyFile(`${body}.prior`, body);
		expect(() => readCommittedArtifact(parent, binding, 0)).toThrow("artifact_group_identity_changed");
		await fsp.link(path.join(shard, "1.ref"), path.join(shard, "alias"));
		expect(() => readCommittedArtifact(parent, binding, 1)).toThrow();
	});

	for (const leaf of ["0.ref", "0.commit", "0.body"]) {
		it.serial(`rejects replacing ${leaf} with identical bytes after reading the original 0.body`, async () => {
			const { parent, binding, shard } = await setup();
			publishArtifactGroup(parent, binding, [first]);
			const target = path.join(shard, leaf);
			const replacement = `${target}.replacement`;
			const originalBytes = await Bun.file(target).bytes();
			const originalStat = await fsp.stat(target, { bigint: true });
			await fsp.copyFile(target, replacement);
			await fsp.chmod(replacement, 0o600);
			let mutated = false;
			const proto = ManagedSessionDescendantStore.prototype;
			const originalRead = proto.readRangeExpectedSync;
			vi.spyOn(proto, "readRangeExpectedSync").mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalRead>
			) {
				const result = originalRead.apply(this, args);
				if (!mutated && args[0] === "0.body" && first.bytes.equals(result.bytes)) {
					fs.renameSync(replacement, target);
					mutated = true;
				}
				return result;
			});
			expect(() => readCommittedArtifact(parent, binding, 0)).toThrow("artifact_group_identity_changed");
			expect(mutated).toBe(true);
			expect(await Bun.file(target).bytes()).toEqual(originalBytes);
			expect((await fsp.stat(target, { bigint: true })).ino).not.toBe(originalStat.ino);
		});
	}

	it.serial("does not acquire recovery for a hit, miss or rejected first reservation", async () => {
		const { parent, binding } = await setup();
		publishArtifactGroup(parent, binding, [first]);
		const namespace = openArtifactNamespace(parent, binding);
		try {
			expect(namespace.reserve(Number.MAX_SAFE_INTEGER - 1)).toBe(1);
		} finally {
			namespace.close();
		}
		const recovery = path.join(parent.dir, ".gjc-recovery");
		const snapshot = () =>
			fs
				.readdirSync(recovery)
				.sort()
				.map(name => {
					const stat = fs.lstatSync(path.join(recovery, name), { bigint: true });
					return [name, stat.ino, stat.size, stat.ctimeNs];
				});
		const before = snapshot();
		const retain = vi.spyOn(ManagedSessionDescendantStore.prototype, "retainExistingSubtree");
		expect(readCommittedArtifact(parent, binding, 0)?.bytes).toEqual(first.bytes);
		expect(readCommittedArtifact(parent, binding, 64)).toBeNull();
		expect(() => publishArtifactGroup(parent, binding, [first, second])).toThrow("artifact_id_exhausted");
		expect(retain).not.toHaveBeenCalled();
		expect(snapshot()).toEqual(before);
		expect(publishArtifactGroup(parent, binding, [first]).start).toBe(Number.MAX_SAFE_INTEGER);
	});

	it("rejects unsafe existing prefixes even on misses and never repairs them", async () => {
		const { parent, binding, shard } = await setup();
		publishArtifactGroup(parent, binding, [first]);
		const prefix = path.dirname(shard);
		await fsp.chmod(prefix, 0o755);
		expect(() => readCommittedArtifact(parent, binding, 0)).toThrow();
		expect(() => readCommittedArtifact(parent, binding, 64)).toThrow();
		expect(() => publishArtifactGroup(parent, binding, [second])).toThrow("artifact_group_unpublished");
		expect((await fsp.stat(prefix)).mode & 0o777).toBe(0o755);
		await fsp.chmod(prefix, 0o700);
		expect(readCommittedArtifact(parent, binding, 0)?.bytes).toEqual(first.bytes);
	});

	it("leaves unrelated replacement evidence intact on both cold and warm publication", async () => {
		const { parent, binding, shard } = await setup();
		for (const [id, directory] of [binding.payload.canonicalPath, shard].entries()) {
			const receipt = path.join(directory, ".gjc-replace-cleanup-unrelated");
			await Bun.write(receipt, "peer");
			const before = await fsp.stat(receipt, { bigint: true });
			expect(publishArtifactGroup(parent, binding, [first]).start).toBe(id);
			expect((await fsp.stat(receipt, { bigint: true })).ino).toBe(before.ino);
			expect(await Bun.file(receipt).text()).toBe("peer");
		}
	});

	for (const leaf of ["0.body", "0.ref"]) {
		for (const afterCommit of [false, true]) {
			it.serial(`detects same-descriptor read corruption of ${leaf} afterCommit=${afterCommit}`, async () => {
				const { parent, binding, shard } = await setup();
				const marker = path.join(shard, "0.commit");
				const proto = ManagedSessionDescendantStore.prototype;
				const read = proto.readRangeExpectedSync;
				vi.spyOn(proto, "readRangeExpectedSync").mockImplementation(function (
					this: ManagedSessionDescendantStore,
					...args: Parameters<typeof read>
				) {
					const result = read.apply(this, args);
					if (args[0] === leaf && result.bytes.length && fs.existsSync(marker) === afterCommit)
						result.bytes[0] = result.bytes[0]! ^ 1;
					return result;
				});
				expect(() => publishArtifactGroup(parent, binding, [first])).toThrow(
					afterCommit ? "artifact_group_unknown" : "artifact_group_unpublished",
				);
				expect(fs.existsSync(marker)).toBe(afterCommit);
				expect(await Bun.file(path.join(shard, "0.body")).text()).toBe("left");
				expect(await Bun.file(path.join(shard, "0.intent")).exists()).toBe(true);
			});
		}
	}

	it("rejects a linked shard ancestor even when the selected bucket is absent", async () => {
		const { parent, binding } = await setup();
		const sibling = await fsp.mkdtemp(path.join(parent.dir, "peer-"));
		await fsp.symlink(sibling, path.join(binding.payload.canonicalPath, "+0.shards"));
		expect(() => readCommittedArtifact(parent, binding, 8)).toThrow("symlink");
		expect(() => publishArtifactGroup(parent, binding, [first])).toThrow("artifact_group_unpublished");
		expect(await fsp.readdir(sibling)).toEqual([]);
	});

	it.serial("does not publish a partial group or rewind on a reference write error", async () => {
		const { parent, binding, shard } = await setup();
		const store = ManagedSessionDescendantStore.prototype;
		const publish = store.publishImmutableArtifact;
		vi.spyOn(store, "publishImmutableArtifact").mockImplementation(function (
			this: ManagedSessionDescendantStore,
			leaf,
			bytes,
		) {
			if (leaf === "1.ref") throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			return publish.call(this, leaf, bytes);
		});
		expect(() => publishArtifactGroup(parent, binding, [first, second])).toThrow("artifact_group_unpublished");
		expect(await fsp.readdir(shard)).toEqual(expect.arrayContaining(["0.intent", "0.body", "1.body", "0.ref"]));
		expect(await Bun.file(path.join(shard, "0.commit")).exists()).toBe(false);
		expect(readCommittedArtifact(parent, binding, 0)).toBeNull();
		expect(readCommittedArtifact(parent, binding, 1)).toBeNull();
		expect(publishArtifactGroup(parent, binding, [first]).start).toBe(2);
	});

	it.serial("retains the journal and never rolls back after an uncertain final publication", async () => {
		const { parent, binding, shard } = await setup();
		const store = ManagedSessionDescendantStore.prototype;
		const publish = store.publishImmutableArtifact;
		vi.spyOn(store, "publishImmutableArtifact").mockImplementation(function (
			this: ManagedSessionDescendantStore,
			leaf,
			bytes,
		) {
			const result = publish.call(this, leaf, bytes);
			if (leaf === "0.commit") throw new Error("lost confirmation");
			return result;
		});
		let failure: unknown;
		try {
			publishArtifactGroup(parent, binding, [first, second]);
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(ArtifactGroupPublicationError);
		expect(failure).toMatchObject({ visibility: "unknown", transaction: { start: 0, count: 2 } });
		expect(await Bun.file(path.join(shard, "0.intent")).exists()).toBe(true);
		expect(readCommittedArtifact(parent, binding, 1)?.bytes).toEqual(second.bytes);
		expect(publishArtifactGroup(parent, binding, [first]).start).toBe(2);
	});

	for (const leaf of ["handoff", "0.intent", "0.body", "1.body", "0.ref", "1.ref", "0.commit"]) {
		it(`recovers visibility and monotonic allocation after SIGKILL following ${leaf}`, async () => {
			const { parent, binding, shard } = await setup();
			const child = Bun.spawnSync(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					`
				import * as fs from "node:fs";
				import {publishArtifactGroup} from "./artifact-group-store";
				import {ManagedSessionDescendantStore,managedDirectoryRoot} from "./managed-session-storage";
				const dir = process.env.OWNER;
				const owner = new ManagedSessionDescendantStore(managedDirectoryRoot(dir),dir);
				const binding = JSON.parse(process.env.BINDING,(key,value)=>key==="dev"||key==="ino"?BigInt(value):value);
				const proto = ManagedSessionDescendantStore.prototype;
				const publish = proto.publishImmutableArtifact;
				proto.publishImmutableArtifact = function(name, bytes) {
					const receipt = publish.call(this, name, bytes);
					if (name === process.env.STOP_AT) process.kill(process.pid, "SIGKILL");
					return receipt;
				};
				publishArtifactGroup(owner, binding, [{tool:"bash",bytes:Buffer.from("left")},{tool:"ssh",bytes:Buffer.from("right")}], expectation => {
					const bytes = Buffer.from(JSON.stringify(expectation));
					if (fs.writeSync(1, bytes) !== bytes.length) return false;
					if (process.env.STOP_AT === "handoff") process.kill(process.pid, "SIGKILL");
					return true;
				});
			`,
				],
				{
					cwd: path.join(import.meta.dir, "../src/session/internal"),
					env: {
						...process.env,
						OWNER: parent.dir,
						STOP_AT: leaf,
						BINDING: JSON.stringify(binding, (_, value) => (typeof value === "bigint" ? String(value) : value)),
					},
					timeout: 8000,
				},
			);
			if (child.signalCode !== "SIGKILL")
				throw new Error(`unexpected child exit ${child.exitCode}: ${child.stderr.toString()}`);
			if (leaf === "handoff") expect(await Bun.file(path.join(shard, "0.intent")).exists()).toBe(false);
			else expect(await Bun.file(path.join(shard, leaf)).exists()).toBe(true);
			// Only the supported handoff supplies the expectation. The monkeypatch
			// above injects the signal; it never reads the intent or returns data.
			const expectation = JSON.parse(child.stdout.toString());
			expect(expectation.slots).toEqual(
				[first, second].map(({ tool, bytes }) => ({
					tool,
					size: bytes.length,
					digest: createHash("sha256").update(bytes).digest("hex"),
				})),
			);
			const inspection = inspectArtifactGroupState(parent, binding, expectation);
			expect(inspection.status).toBe(leaf === "0.commit" ? "committed" : "uncommitted");
			if (inspection.status === "committed") expect(inspection.items.map(item => item.id)).toEqual([0, 1]);
			for (const [id, body] of [first, second].entries()) {
				const found = readCommittedArtifact(parent, binding, id);
				if (leaf === "0.commit") expect(found?.bytes).toEqual(body.bytes);
				else expect(found).toBeNull();
			}
			expect(publishArtifactGroup(parent, binding, [first]).start).toBe(2);
		}, 15000);
	}
});
