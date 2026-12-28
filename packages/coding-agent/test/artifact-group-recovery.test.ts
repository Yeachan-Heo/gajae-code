import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ArtifactGroupIdentity,
	type ArtifactGroupItem,
	encodeArtifactGroup,
} from "../src/session/internal/artifact-group-record";
import {
	type ArtifactGroupBody,
	type ArtifactGroupExpectedSlot,
	inspectArtifactGroupState,
	publishArtifactGroup,
} from "../src/session/internal/artifact-group-store";
import { type ArtifactNamespaceBinding, createArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const OTHER_GENERATION = "cccccccc-ccc4-4ccc-8ccc-cccccccccccc";
const OTHER_GROUP = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const stores: ManagedSessionDescendantStore[] = [];
const first: ArtifactGroupBody = { tool: "bash", bytes: Buffer.from("left") };
const second: ArtifactGroupBody = { tool: "ssh", bytes: Buffer.from("right") };

async function setup() {
	const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "group-recovery-")));
	const parent = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(parent);
	const binding = await createArtifactNamespace(parent);
	return { parent, binding };
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const parent of stores.splice(0)) {
		parent.close();
		await fsp.rm(parent.dir, { recursive: true, force: true });
	}
});

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function slotOf(body: ArtifactGroupBody): ArtifactGroupExpectedSlot {
	return { tool: body.tool, size: body.bytes.byteLength, digest: sha256Hex(body.bytes) };
}

function expectedSlots(slots: readonly (ArtifactGroupBody | null)[]): (ArtifactGroupExpectedSlot | null)[] {
	return slots.map(slot => (slot === null ? null : slotOf(slot)));
}

function shardPath(binding: ArtifactNamespaceBinding, id: number): string {
	const hex = Math.floor(id / 64)
		.toString(16)
		.padStart(12, "0");
	return path.join(binding.payload.canonicalPath, "shards", ...hex.match(/../g)!);
}

function snapshotTree(root: string): unknown[] {
	const entries: unknown[] = [];
	const walk = (directory: string, prefix: string): void => {
		for (const name of fs.readdirSync(directory).sort()) {
			const full = path.join(directory, name);
			const stat = fs.lstatSync(full, { bigint: true });
			const relative = prefix ? `${prefix}/${name}` : name;
			if (stat.isDirectory()) {
				entries.push([relative, "d", stat.ino, stat.mode]);
				walk(full, relative);
			} else {
				entries.push([relative, "f", stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode]);
			}
		}
	};
	walk(root, "");
	return entries;
}

async function replaceLeaf(target: string, bytes: Uint8Array): Promise<void> {
	const original = await fsp.stat(target);
	const temporary = `${target}.replacement`;
	await fsp.writeFile(temporary, bytes);
	await fsp.chmod(temporary, original.mode & 0o777);
	await fsp.rename(temporary, target);
}

describe.skipIf(process.platform !== "linux")("artifact group resume inspection", () => {
	it.serial("confirms committed groups with gaps and empty memberships", async () => {
		const { parent, binding } = await setup();
		const gapped = publishArtifactGroup(parent, binding, [first, null, second]);
		const committed = inspectArtifactGroupState(parent, binding, {
			transaction: gapped,
			slots: expectedSlots([first, null, second]),
		});
		expect(committed.status).toBe("committed");
		if (committed.status === "committed") {
			expect(committed.items.map(item => [item.id, item.tool, item.untrusted])).toEqual([
				[0, "bash", false],
				[2, "ssh", true],
			]);
		}

		const empty = publishArtifactGroup(parent, binding, [null, null]);
		const emptyResult = inspectArtifactGroupState(parent, binding, {
			transaction: empty,
			slots: [null, null],
		});
		expect(emptyResult.status).toBe("committed");
		if (emptyResult.status === "committed") expect(emptyResult.items).toEqual([]);

		const unexpected = inspectArtifactGroupState(parent, binding, {
			transaction: empty,
			slots: expectedSlots([first, null]),
		});
		expect(unexpected.status).toBe("unknown");
	});

	it.serial("requires the canonical commit membership to match the expected present slots exactly", async () => {
		const { parent, binding } = await setup();
		const transaction = publishArtifactGroup(parent, binding, [first, null, second]);
		const shard = shardPath(binding, transaction.start);
		const missingExpected = inspectArtifactGroupState(parent, binding, {
			transaction,
			slots: expectedSlots([first, null, null]),
		});
		expect(missingExpected.status).toBe("unknown");

		const changedDigest = inspectArtifactGroupState(parent, binding, {
			transaction,
			slots: [slotOf(first), null, { tool: second.tool, size: second.bytes.byteLength, digest: "0".repeat(64) }],
		});
		expect(changedDigest.status).toBe("unknown");

		const item0: ArtifactGroupItem = {
			id: 0,
			tool: first.tool,
			size: first.bytes.byteLength,
			digest: sha256Hex(first.bytes),
			identity: "a".repeat(64),
			untrusted: false,
		};
		const gapItem: ArtifactGroupItem = {
			id: 1,
			tool: "read",
			size: 1,
			digest: "b".repeat(64),
			identity: "c".repeat(64),
			untrusted: false,
		};
		const item2: ArtifactGroupItem = {
			id: 2,
			tool: second.tool,
			size: second.bytes.byteLength,
			digest: sha256Hex(second.bytes),
			identity: "d".repeat(64),
			untrusted: true,
		};
		const forged = encodeArtifactGroup(transaction, [item0, gapItem, item2]);
		await replaceLeaf(path.join(shard, "0.commit"), forged.commit);
		const forgery = inspectArtifactGroupState(parent, binding, {
			transaction,
			slots: expectedSlots([first, null, second]),
		});
		expect(forgery.status).toBe("unknown");

		const gapPresent = inspectArtifactGroupState(parent, binding, {
			transaction,
			slots: expectedSlots([first, second, second]),
		});
		expect(gapPresent.status).toBe("unknown");
	});

	it.serial("returns unknown when expected references, bodies, intent, or commit evidence is missing", async () => {
		for (const leaf of ["0.intent", "0.body", "0.ref"]) {
			const { parent, binding } = await setup();
			const transaction = publishArtifactGroup(parent, binding, [first]);
			const shard = shardPath(binding, transaction.start);
			await fsp.unlink(path.join(shard, leaf));
			const result = inspectArtifactGroupState(parent, binding, {
				transaction,
				slots: expectedSlots([first]),
			});
			expect(result.status).toBe("unknown");
			expect(fs.existsSync(path.join(shard, leaf))).toBe(false);
		}
	});

	it.serial("distinguishes observed uncommitted from unknown and never repairs or retries", async () => {
		const { parent, binding } = await setup();
		const transaction = publishArtifactGroup(parent, binding, [first, second]);
		const shard = shardPath(binding, transaction.start);
		await fsp.unlink(path.join(shard, "0.commit"));
		const before = snapshotTree(parent.dir);
		const result = inspectArtifactGroupState(parent, binding, {
			transaction,
			slots: expectedSlots([first, second]),
		});
		expect(result.status).toBe("uncommitted");
		expect(snapshotTree(parent.dir)).toEqual(before);
		expect(fs.existsSync(path.join(shard, "0.commit"))).toBe(false);
		expect(publishArtifactGroup(parent, binding, [first]).start).toBe(2);

		const empty = await setup();
		const untouchedTransaction: ArtifactGroupIdentity = {
			generation: empty.binding.generation,
			group: OTHER_GROUP,
			start: 0,
			count: 1,
		};
		const untouchedBefore = snapshotTree(empty.parent.dir);
		const untouched = inspectArtifactGroupState(empty.parent, empty.binding, {
			transaction: untouchedTransaction,
			slots: expectedSlots([first]),
		});
		expect(untouched.status).toBe("uncommitted");
		expect(fs.existsSync(shardPath(empty.binding, 0))).toBe(false);
		expect(snapshotTree(empty.parent.dir)).toEqual(untouchedBefore);

		const bodyWithoutIntent = await setup();
		const bodyTransaction = publishArtifactGroup(bodyWithoutIntent.parent, bodyWithoutIntent.binding, [first]);
		const bodyShard = shardPath(bodyWithoutIntent.binding, bodyTransaction.start);
		await fsp.unlink(path.join(bodyShard, "0.intent"));
		await fsp.unlink(path.join(bodyShard, "0.commit"));
		await fsp.unlink(path.join(bodyShard, "0.ref"));
		expect(
			inspectArtifactGroupState(bodyWithoutIntent.parent, bodyWithoutIntent.binding, {
				transaction: bodyTransaction,
				slots: expectedSlots([first]),
			}).status,
		).toBe("unknown");
	});

	it.serial("returns unknown for corrupted leaves and same-size leaf replacements", async () => {
		for (const leaf of ["0.intent", "0.body", "0.ref", "0.commit"]) {
			const { parent, binding } = await setup();
			const transaction = publishArtifactGroup(parent, binding, [first]);
			const target = path.join(shardPath(binding, transaction.start), leaf);
			const bytes = await Bun.file(target).bytes();
			const corrupted = Buffer.from(bytes);
			const last = corrupted.length - 1;
			corrupted[last] = corrupted[last] === 0x7d ? 0x5d : corrupted[last]! ^ 1;
			await fsp.writeFile(target, corrupted);
			const result = inspectArtifactGroupState(parent, binding, {
				transaction,
				slots: expectedSlots([first]),
			});
			expect(result.status).toBe("unknown");
			expect(Buffer.compare(await Bun.file(target).bytes(), corrupted)).toBe(0);
		}

		const { parent, binding } = await setup();
		const transaction = publishArtifactGroup(parent, binding, [first]);
		const body = path.join(shardPath(binding, transaction.start), "0.body");
		const before = await fsp.stat(body, { bigint: true });
		await replaceLeaf(body, first.bytes);
		const after = await fsp.stat(body, { bigint: true });
		expect(after.ino).not.toBe(before.ino);
		expect(
			inspectArtifactGroupState(parent, binding, {
				transaction,
				slots: expectedSlots([first]),
			}).status,
		).toBe("unknown");
		expect(await Bun.file(body).text()).toBe("left");
		await replaceLeaf(body, Buffer.from("riff"));
		expect(
			inspectArtifactGroupState(parent, binding, {
				transaction,
				slots: expectedSlots([first]),
			}).status,
		).toBe("unknown");
		expect(await Bun.file(body).text()).toBe("riff");
	});

	it.serial("inspects only the selected transaction and rejects other-group substitution", async () => {
		const { parent, binding } = await setup();
		const selected = publishArtifactGroup(parent, binding, [first]);
		const other = publishArtifactGroup(parent, binding, [second]);
		const otherShard = shardPath(binding, other.start);
		const otherBody = path.join(otherShard, `${other.start}.body`);
		await fsp.writeFile(otherBody, Buffer.from("wrong"));
		const selectedResult = inspectArtifactGroupState(parent, binding, {
			transaction: selected,
			slots: expectedSlots([first]),
		});
		expect(selectedResult.status).toBe("committed");
		expect(
			inspectArtifactGroupState(parent, binding, {
				transaction: other,
				slots: expectedSlots([second]),
			}).status,
		).toBe("unknown");

		for (const leaf of ["intent", "ref", "commit"]) {
			const replacement = await setup();
			const firstTransaction = publishArtifactGroup(replacement.parent, replacement.binding, [first]);
			const secondTransaction = publishArtifactGroup(replacement.parent, replacement.binding, [second]);
			const source = path.join(shardPath(replacement.binding, secondTransaction.start), `1.${leaf}`);
			const target = path.join(shardPath(replacement.binding, firstTransaction.start), `0.${leaf}`);
			await replaceLeaf(target, await Bun.file(source).bytes());
			expect(
				inspectArtifactGroupState(replacement.parent, replacement.binding, {
					transaction: firstTransaction,
					slots: expectedSlots([first]),
				}).status,
			).toBe("unknown");
		}

		const sameRange = await setup();
		const sameTransaction = publishArtifactGroup(sameRange.parent, sameRange.binding, [first]);
		const otherGroupIdentity: ArtifactGroupIdentity = {
			...sameTransaction,
			group: OTHER_GROUP,
		};
		const otherGroupCommit = encodeArtifactGroup(otherGroupIdentity, [
			{
				id: sameTransaction.start,
				tool: first.tool,
				size: first.bytes.byteLength,
				digest: sha256Hex(first.bytes),
				identity: "e".repeat(64),
				untrusted: false,
			},
		]).commit;
		await replaceLeaf(
			path.join(shardPath(sameRange.binding, sameTransaction.start), `${sameTransaction.start}.commit`),
			otherGroupCommit,
		);
		expect(
			inspectArtifactGroupState(sameRange.parent, sameRange.binding, {
				transaction: sameTransaction,
				slots: expectedSlots([first]),
			}).status,
		).toBe("unknown");
	});

	it.serial("returns unknown on permission loss or marker tampering without repairing either", async () => {
		const { parent, binding } = await setup();
		const transaction = publishArtifactGroup(parent, binding, [first]);
		const shard = shardPath(binding, transaction.start);
		const expectation = { transaction, slots: expectedSlots([first]) };

		for (const directory of [shard]) {
			const originalMode = (await fsp.stat(directory)).mode & 0o777;
			await fsp.chmod(directory, 0o755);
			expect(inspectArtifactGroupState(parent, binding, expectation).status).toBe("unknown");
			expect((await fsp.stat(directory)).mode & 0o777).toBe(0o755);
			await fsp.chmod(directory, originalMode);
			expect(inspectArtifactGroupState(parent, binding, expectation).status).toBe("committed");
		}

		const markers = [
			path.join(parent.dir, "artifact-generation"),
			path.join(binding.root.canonicalPath, "generation"),
		];
		for (const marker of markers) {
			const originalMode = (await fsp.stat(marker)).mode & 0o777;
			await fsp.chmod(marker, 0o644);
			expect(inspectArtifactGroupState(parent, binding, expectation).status).toBe("unknown");
			expect((await fsp.stat(marker)).mode & 0o777).toBe(0o644);
			await fsp.chmod(marker, originalMode);
			expect(inspectArtifactGroupState(parent, binding, expectation).status).toBe("committed");
		}

		for (const marker of markers) {
			const original = await Bun.file(marker).text();
			await fsp.writeFile(marker, OTHER_GENERATION);
			expect(inspectArtifactGroupState(parent, binding, expectation).status).toBe("unknown");
			expect(await Bun.file(marker).text()).toBe(OTHER_GENERATION);
			await fsp.writeFile(marker, original);
			expect(inspectArtifactGroupState(parent, binding, expectation).status).toBe("committed");
		}

		const bodyCase = await setup();
		const bodyTransaction = publishArtifactGroup(bodyCase.parent, bodyCase.binding, [first]);
		const body = path.join(shardPath(bodyCase.binding, bodyTransaction.start), "0.body");
		const bodyExpectation = { transaction: bodyTransaction, slots: expectedSlots([first]) };
		const originalMode = (await fsp.stat(body)).mode & 0o777;
		await fsp.chmod(body, 0o644);
		expect(inspectArtifactGroupState(bodyCase.parent, bodyCase.binding, bodyExpectation).status).toBe("unknown");
		expect((await fsp.stat(body)).mode & 0o777).toBe(0o644);
		await fsp.chmod(body, originalMode);
		expect(inspectArtifactGroupState(bodyCase.parent, bodyCase.binding, bodyExpectation).status).toBe("unknown");
		expect(await Bun.file(body).text()).toBe("left");
	});

	it.serial("returns unknown when a leaf is replaced during revalidation", async () => {
		const { parent, binding } = await setup();
		const transaction = publishArtifactGroup(parent, binding, [first, second]);
		const shard = shardPath(binding, transaction.start);
		const proto = ManagedSessionDescendantStore.prototype;
		const originalRead = proto.readRangeExpectedSync;
		let mutated = false;
		vi.spyOn(proto, "readRangeExpectedSync").mockImplementation(function (
			this: ManagedSessionDescendantStore,
			...args: Parameters<typeof originalRead>
		) {
			const result = originalRead.apply(this, args);
			if (!mutated && args[0] === "1.body" && result.bytes.byteLength > 0) {
				mutated = true;
				const target = path.join(shard, "1.body");
				const temporary = `${target}.delayed`;
				const mode = fs.statSync(target).mode & 0o777;
				fs.writeFileSync(temporary, Buffer.from("right"), { mode });
				fs.chmodSync(temporary, mode);
				fs.renameSync(temporary, target);
			}
			return result;
		});
		const result = inspectArtifactGroupState(parent, binding, {
			transaction,
			slots: expectedSlots([first, second]),
		});
		expect(mutated).toBe(true);
		expect(result.status).toBe("unknown");
	});

	it.serial("is read-only, enumerates no buckets, and acquires no recovery", async () => {
		const { parent, binding } = await setup();
		const transaction = publishArtifactGroup(parent, binding, [first, null, second]);
		const before = snapshotTree(parent.dir);
		const open = vi.spyOn(fs, "opendirSync");
		const list = vi.spyOn(fs, "readdirSync");
		const retain = vi.spyOn(ManagedSessionDescendantStore.prototype, "retainExistingSubtree");
		const openBucket = vi.spyOn(ManagedSessionDescendantStore.prototype, "openArtifactBucketForPublication");
		const publish = vi.spyOn(ManagedSessionDescendantStore.prototype, "publishImmutableArtifact");
		const result = inspectArtifactGroupState(parent, binding, {
			transaction,
			slots: expectedSlots([first, null, second]),
		});
		expect(result.status).toBe("committed");
		expect(open).not.toHaveBeenCalled();
		expect(list).not.toHaveBeenCalled();
		expect(retain).not.toHaveBeenCalled();
		expect(openBucket).not.toHaveBeenCalled();
		expect(publish).not.toHaveBeenCalled();
		vi.restoreAllMocks();
		expect(snapshotTree(parent.dir)).toEqual(before);
	});

	it.serial("validates the trusted identity and 64 MiB total before touching storage", async () => {
		const { parent, binding } = await setup();
		const transaction: ArtifactGroupIdentity = {
			generation: binding.generation,
			group: OTHER_GROUP,
			start: 0,
			count: 1,
		};
		expect(() =>
			inspectArtifactGroupState(parent, binding, {
				transaction: { ...transaction, generation: OTHER_GENERATION },
				slots: expectedSlots([first]),
			}),
		).toThrow("artifact_group_generation_mismatch");
		expect(() =>
			inspectArtifactGroupState(parent, binding, {
				transaction,
				slots: [],
			}),
		).toThrow("artifact_group_intent_slots_invalid");
		expect(() =>
			inspectArtifactGroupState(parent, binding, {
				transaction,
				slots: [{ tool: "bash", size: 64 * 1024 * 1024 + 1, digest: "a".repeat(64) }],
			}),
		).toThrow("artifact_group_capacity_exceeded");
	});

	for (const leaf of ["0.intent", "0.body", "1.body", "0.ref", "1.ref", "0.commit"]) {
		it.serial(
			`reports SIGKILL after ${leaf} without mutating or retrying`,
			async () => {
				const { parent, binding } = await setup();
				const shard = shardPath(binding, 0);
				const child = Bun.spawnSync(
					[
						process.execPath,
						"--no-env-file",
						"-e",
						`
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
				publishArtifactGroup(owner, binding, [{tool:"bash",bytes:Buffer.from("left")},{tool:"ssh",bytes:Buffer.from("right")}]);
			`,
					],
					{
						cwd: path.join(import.meta.dir, "../src/session/internal"),
						env: {
							...process.env,
							OWNER: parent.dir,
							STOP_AT: leaf,
							BINDING: JSON.stringify(binding, (_, value) =>
								typeof value === "bigint" ? String(value) : value,
							),
						},
						timeout: 8000,
					},
				);
				if (child.signalCode !== "SIGKILL")
					throw new Error(`unexpected child exit ${child.exitCode}: ${child.stderr.toString()}`);
				expect(await Bun.file(path.join(shard, leaf)).exists()).toBe(true);
				const parsed = JSON.parse(await Bun.file(path.join(shard, "0.intent")).text()) as {
					transaction: ArtifactGroupIdentity;
				};
				const transaction = parsed.transaction;
				const before = snapshotTree(shard);
				const result = inspectArtifactGroupState(parent, binding, {
					transaction,
					slots: expectedSlots([first, second]),
				});
				if (leaf === "0.commit") {
					expect(result.status).toBe("committed");
					if (result.status === "committed") expect(result.items.map(item => item.id)).toEqual([0, 1]);
				} else {
					expect(result.status).toBe("uncommitted");
				}
				expect(snapshotTree(shard)).toEqual(before);
				expect(publishArtifactGroup(parent, binding, [first]).start).toBe(2);
			},
			15000,
		);
	}
});
