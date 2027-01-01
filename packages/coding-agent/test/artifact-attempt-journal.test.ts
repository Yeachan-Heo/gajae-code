import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ArtifactGroupIdentity } from "../src/session/internal/artifact-group-record";
import {
	type ArtifactAttemptTicket,
	type ArtifactGroupBody,
	ArtifactGroupPublicationError,
	createArtifactAttemptTicket,
	inspectJournaledArtifactGroup,
	publishArtifactGroup,
	publishJournaledArtifactGroup,
	readCommittedArtifact,
} from "../src/session/internal/artifact-group-store";
import { type ArtifactNamespaceBinding, createArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const OTHER_GENERATION = "cccccccc-ccc4-4ccc-8ccc-cccccccccccc";
const STAGES = ["before-journal", "journal", "0.intent", "0.body", "1.body", "0.ref", "1.ref", "0.commit"] as const;
const stores: ManagedSessionDescendantStore[] = [];
const first: ArtifactGroupBody = { tool: "bash", bytes: Buffer.from("left") };
const second: ArtifactGroupBody = { tool: "ssh", bytes: Buffer.from("right") };

async function setup() {
	const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "attempt-journal-")));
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

function journalHex(group: string): string {
	return group.replaceAll("-", "");
}

function journalName(group: string): string {
	return `${BigInt(`0x${journalHex(group)}`)}.intent`;
}

function journalFilePath(ownerDir: string, group: string): string {
	const hex = journalHex(group);
	return path.join(ownerDir, "+0.shards", ...hex.slice(0, 12).match(/../g)!, journalName(group));
}

function shardPath(binding: ArtifactNamespaceBinding, id: number): string {
	const hex = Math.floor(id / 64)
		.toString(16)
		.padStart(12, "0");
	return path.join(binding.payload.canonicalPath, "+0.shards", ...hex.match(/../g)!);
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

function bindingEnv(binding: ArtifactNamespaceBinding): string {
	return JSON.stringify(binding, (_, value) => (typeof value === "bigint" ? String(value) : value));
}

function differentManifestSha(manifestSha256: string): string {
	return `${manifestSha256.slice(0, -1)}${manifestSha256.endsWith("0") ? "1" : "0"}`;
}

describe.skipIf(process.platform !== "linux")("journaled artifact attempts", () => {
	it.serial("issues an inert ticket and publishes the journal under the owner, not the payload", async () => {
		const { parent, binding } = await setup();
		const slots = [first, second];
		const before = snapshotTree(parent.dir);
		const ticket = createArtifactAttemptTicket(binding, slots);
		expect(ticket.generation).toBe(binding.generation);
		expect(ticket.group).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(ticket.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
		expect(Object.isFrozen(ticket)).toBe(true);
		expect(snapshotTree(parent.dir)).toEqual(before);
		expect(fs.existsSync(journalFilePath(parent.dir, ticket.group))).toBe(false);
		expect(inspectJournaledArtifactGroup(parent, binding, ticket)).toEqual({ status: "unknown" });
		expect(snapshotTree(parent.dir)).toEqual(before);

		const identity = publishJournaledArtifactGroup(parent, binding, ticket, [
			{ tool: "bash", bytes: Buffer.from("left") },
			{ tool: "ssh", bytes: Buffer.from("right") },
		]);
		expect(identity).toEqual({
			generation: binding.generation,
			group: ticket.group,
			start: 0,
			count: 2,
		});
		expect(Object.isFrozen(identity)).toBe(true);
		const journalFile = journalFilePath(parent.dir, ticket.group);
		expect(fs.existsSync(journalFile)).toBe(true);
		const hex = journalHex(ticket.group);
		const shardDirectories = hex.slice(0, 12).match(/../g)!;
		expect(
			fs.existsSync(
				path.join(binding.payload.canonicalPath, "+0.shards", ...shardDirectories, journalName(ticket.group)),
			),
		).toBe(false);

		const inspection = inspectJournaledArtifactGroup(parent, binding, ticket);
		expect(inspection.status).toBe("committed");
		if (inspection.status !== "committed") throw new Error("expected committed journaled group");
		expect(inspection.transaction).toEqual(identity);
		expect(inspection.items.map(({ id, tool, untrusted }) => [id, tool, untrusted])).toEqual([
			[0, "bash", false],
			[1, "ssh", true],
		]);
		expect(readCommittedArtifact(parent, binding, 0)?.bytes).toEqual(first.bytes);
		expect(readCommittedArtifact(parent, binding, 1)?.bytes).toEqual(second.bytes);

		const altered = { ...ticket, manifestSha256: differentManifestSha(ticket.manifestSha256) };
		expect(inspectJournaledArtifactGroup(parent, binding, altered)).toEqual({ status: "unknown" });
	});

	it.serial("rejects malformed tickets and slots before touching storage", async () => {
		const { parent, binding } = await setup();
		const slots = [first, second];
		const ticket = createArtifactAttemptTicket(binding, slots);
		const before = snapshotTree(parent.dir);
		const invalidTickets: ArtifactAttemptTicket[] = [
			{ ...ticket, generation: OTHER_GENERATION },
			{ ...ticket, group: "not-a-uuid" },
			{ ...ticket, group: "00000000-0000-4000-8000-00000000000A" },
			{ ...ticket, group: "00000000-0000-0000-0000-000000000000" },
			{ ...ticket, manifestSha256: "a".repeat(63) },
			{ ...ticket, manifestSha256: "A".repeat(64) },
			{ ...ticket, manifestSha256: "not-a-sha" },
		];
		for (const invalid of invalidTickets) {
			expect(() => publishJournaledArtifactGroup(parent, binding, invalid, slots)).toThrow(
				"artifact_attempt_ticket_invalid",
			);
			expect(inspectJournaledArtifactGroup(parent, binding, invalid)).toEqual({ status: "unknown" });
		}
		const wrongDigest = { ...ticket, manifestSha256: differentManifestSha(ticket.manifestSha256) };
		expect(() => publishJournaledArtifactGroup(parent, binding, wrongDigest, slots)).toThrow(
			"artifact_attempt_manifest_changed",
		);
		expect(inspectJournaledArtifactGroup(parent, binding, wrongDigest)).toEqual({ status: "unknown" });

		expect(() => createArtifactAttemptTicket(binding, [])).toThrow("invalid_artifact_id_count");
		expect(() =>
			createArtifactAttemptTicket(
				binding,
				Array.from({ length: 4097 }, () => null),
			),
		).toThrow("invalid_artifact_id_count");
		for (const badSlots of [
			[{ tool: "bad tool", bytes: Buffer.from("x") }],
			[{ tool: "", bytes: Buffer.from("x") }],
			[{ tool: "a".repeat(65), bytes: Buffer.from("x") }],
			[{ tool: "bash", bytes: "not bytes" }],
			[null, "not a slot"],
		]) {
			expect(() =>
				createArtifactAttemptTicket(binding, badSlots as unknown as (ArtifactGroupBody | null)[]),
			).toThrow("invalid_artifact_group_body");
		}
		expect(() => publishJournaledArtifactGroup(parent, binding, ticket, [])).toThrow("invalid_artifact_id_count");
		expect(() =>
			publishJournaledArtifactGroup(parent, binding, ticket, [
				{ tool: "bad tool", bytes: Buffer.from("x") },
				second,
			]),
		).toThrow("invalid_artifact_group_body");
		expect(() =>
			publishJournaledArtifactGroup(parent, binding, ticket, [
				{ tool: "bash", bytes: "not bytes" as unknown as Uint8Array },
				second,
			]),
		).toThrow("invalid_artifact_group_body");
		for (const changed of [
			[second, second],
			[first],
			[first, second, null],
			[{ tool: "bash", bytes: Buffer.from("rift") }, second],
		]) {
			expect(() =>
				publishJournaledArtifactGroup(parent, binding, ticket, changed as (ArtifactGroupBody | null)[]),
			).toThrow("artifact_attempt_manifest_changed");
		}
		expect(snapshotTree(parent.dir)).toEqual(before);
	});

	it.serial("publishes and inspects empty memberships, gaps, and SSH slots", async () => {
		const { parent, binding } = await setup();
		const emptySlots: (ArtifactGroupBody | null)[] = [null, null];
		const emptyTicket = createArtifactAttemptTicket(binding, emptySlots);
		const emptyIdentity = publishJournaledArtifactGroup(parent, binding, emptyTicket, emptySlots);
		expect(emptyIdentity).toMatchObject({
			generation: binding.generation,
			group: emptyTicket.group,
			start: 0,
			count: 2,
		});
		const emptyInspection = inspectJournaledArtifactGroup(parent, binding, emptyTicket);
		expect(emptyInspection.status).toBe("committed");
		if (emptyInspection.status !== "committed") throw new Error("expected committed empty group");
		expect(emptyInspection.transaction).toEqual(emptyIdentity);
		expect(emptyInspection.items).toEqual([]);
		expect(readCommittedArtifact(parent, binding, 0)).toBeNull();
		expect(readCommittedArtifact(parent, binding, 1)).toBeNull();

		const gappedSlots: (ArtifactGroupBody | null)[] = [first, null, second];
		const gappedTicket = createArtifactAttemptTicket(binding, gappedSlots);
		const gappedIdentity = publishJournaledArtifactGroup(parent, binding, gappedTicket, gappedSlots);
		expect(gappedIdentity).toMatchObject({
			generation: binding.generation,
			group: gappedTicket.group,
			start: 2,
			count: 3,
		});
		const gappedInspection = inspectJournaledArtifactGroup(parent, binding, gappedTicket);
		expect(gappedInspection.status).toBe("committed");
		if (gappedInspection.status !== "committed") throw new Error("expected committed gapped group");
		expect(gappedInspection.transaction).toEqual(gappedIdentity);
		expect(gappedInspection.items.map(({ id, tool, untrusted }) => [id, tool, untrusted])).toEqual([
			[2, "bash", false],
			[4, "ssh", true],
		]);
		expect(readCommittedArtifact(parent, binding, 2)?.bytes).toEqual(first.bytes);
		expect(readCommittedArtifact(parent, binding, 3)).toBeNull();
		expect(readCommittedArtifact(parent, binding, 4)?.item).toMatchObject({
			id: 4,
			tool: "ssh",
			untrusted: true,
		});
		expect(readCommittedArtifact(parent, binding, 4)?.bytes).toEqual(second.bytes);
	});

	it.serial("keeps tickets and journals scoped to one session and binding", async () => {
		const left = await setup();
		const right = await setup();
		const slots = [first, second];
		const ticket = createArtifactAttemptTicket(left.binding, slots);
		const rightBefore = snapshotTree(right.parent.dir);
		const leftBefore = snapshotTree(left.parent.dir);
		expect(() => publishJournaledArtifactGroup(right.parent, right.binding, ticket, slots)).toThrow(
			"artifact_attempt_ticket_invalid",
		);
		expect(inspectJournaledArtifactGroup(right.parent, right.binding, ticket)).toEqual({ status: "unknown" });
		expect(snapshotTree(right.parent.dir)).toEqual(rightBefore);
		expect(snapshotTree(left.parent.dir)).toEqual(leftBefore);

		const identity = publishJournaledArtifactGroup(left.parent, left.binding, ticket, slots);
		expect(snapshotTree(right.parent.dir)).toEqual(rightBefore);
		expect(() =>
			publishJournaledArtifactGroup(
				right.parent,
				right.binding,
				{ ...ticket, generation: right.binding.generation },
				slots,
			),
		).toThrow("artifact_attempt_manifest_changed");
		expect(snapshotTree(right.parent.dir)).toEqual(rightBefore);
		expect(() => publishJournaledArtifactGroup(right.parent, left.binding, ticket, slots)).toThrow();
		expect(inspectJournaledArtifactGroup(right.parent, left.binding, ticket)).toEqual({ status: "unknown" });
		expect(snapshotTree(right.parent.dir)).toEqual(rightBefore);

		const leftBeforeInspection = snapshotTree(left.parent.dir);
		const leftInspection = inspectJournaledArtifactGroup(left.parent, left.binding, ticket);
		expect(leftInspection.status).toBe("committed");
		if (leftInspection.status === "committed") expect(leftInspection.transaction).toEqual(identity);
		expect(inspectJournaledArtifactGroup(left.parent, right.binding, ticket)).toEqual({ status: "unknown" });
		expect(snapshotTree(left.parent.dir)).toEqual(leftBeforeInspection);
	});

	it.serial("returns unknown for unpublished or missing journals without creating or repairing them", async () => {
		const { parent, binding } = await setup();
		const slots = [first, second];
		const ticket = createArtifactAttemptTicket(binding, slots);
		const before = snapshotTree(parent.dir);
		expect(inspectJournaledArtifactGroup(parent, binding, ticket)).toEqual({ status: "unknown" });
		expect(snapshotTree(parent.dir)).toEqual(before);
		expect(fs.existsSync(journalFilePath(parent.dir, ticket.group))).toBe(false);

		const identity = publishJournaledArtifactGroup(parent, binding, ticket, slots);
		expect(identity.start).toBe(0);
		const journalFile = journalFilePath(parent.dir, ticket.group);
		expect(fs.existsSync(journalFile)).toBe(true);
		await fsp.unlink(journalFile);
		const afterUnlink = snapshotTree(parent.dir);
		expect(inspectJournaledArtifactGroup(parent, binding, ticket)).toEqual({ status: "unknown" });
		expect(snapshotTree(parent.dir)).toEqual(afterUnlink);
		expect(fs.existsSync(journalFile)).toBe(false);
	});

	it.serial(
		"returns unknown for missing group evidence and observed uncommitted without a commit marker",
		async () => {
			for (const leaf of ["intent", "ref", "body"]) {
				const { parent, binding } = await setup();
				const slots = [first, second];
				const ticket = createArtifactAttemptTicket(binding, slots);
				const identity = publishJournaledArtifactGroup(parent, binding, ticket, slots);
				const target = path.join(shardPath(binding, identity.start), `${identity.start}.${leaf}`);
				await fsp.unlink(target);
				const before = snapshotTree(parent.dir);
				const inspection = inspectJournaledArtifactGroup(parent, binding, ticket);
				expect(inspection.status).toBe("unknown");
				expect(fs.existsSync(target)).toBe(false);
				expect(snapshotTree(parent.dir)).toEqual(before);
			}
			const { parent, binding } = await setup();
			const slots = [first, second];
			const ticket = createArtifactAttemptTicket(binding, slots);
			const identity = publishJournaledArtifactGroup(parent, binding, ticket, slots);
			const commit = path.join(shardPath(binding, identity.start), `${identity.start}.commit`);
			await fsp.unlink(commit);
			const before = snapshotTree(parent.dir);
			const inspection = inspectJournaledArtifactGroup(parent, binding, ticket);
			expect(inspection.status).toBe("uncommitted");
			if (inspection.status === "uncommitted") expect(inspection.transaction).toEqual(identity);
			expect(snapshotTree(parent.dir)).toEqual(before);
			expect(fs.existsSync(commit)).toBe(false);
		},
	);

	it.serial("preserves the journal and partial evidence after a failed write without rollback or retry", async () => {
		const { parent, binding } = await setup();
		const slots = [first, second];
		const ticket = createArtifactAttemptTicket(binding, slots);
		const shard = shardPath(binding, 0);
		const proto = ManagedSessionDescendantStore.prototype;
		const publish = proto.publishImmutableArtifact;
		vi.spyOn(proto, "publishImmutableArtifact").mockImplementation(function (
			this: ManagedSessionDescendantStore,
			leaf,
			bytes,
		) {
			if (leaf === "1.ref") throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			return publish.call(this, leaf, bytes);
		});
		let failure: unknown;
		try {
			publishJournaledArtifactGroup(parent, binding, ticket, slots);
		} catch (error) {
			failure = error;
		}
		vi.restoreAllMocks();
		expect(failure).toBeInstanceOf(ArtifactGroupPublicationError);
		expect(failure).toMatchObject({
			visibility: "unpublished",
			transaction: { generation: binding.generation, group: ticket.group, start: 0, count: 2 },
		});
		const journalFile = journalFilePath(parent.dir, ticket.group);
		expect(fs.existsSync(journalFile)).toBe(true);
		for (const leaf of ["0.intent", "0.body", "1.body", "0.ref"]) {
			expect(fs.existsSync(path.join(shard, leaf))).toBe(true);
		}
		expect(fs.existsSync(path.join(shard, "1.ref"))).toBe(false);
		expect(fs.existsSync(path.join(shard, "0.commit"))).toBe(false);
		const journalBytes = await Bun.file(journalFile).bytes();
		const beforeInspection = snapshotTree(parent.dir);
		const inspection = inspectJournaledArtifactGroup(parent, binding, ticket);
		expect(inspection.status).toBe("uncommitted");
		if (inspection.status === "uncommitted") {
			expect(inspection.transaction).toEqual({
				generation: binding.generation,
				group: ticket.group,
				start: 0,
				count: 2,
			});
		}
		expect(snapshotTree(parent.dir)).toEqual(beforeInspection);
		expect(() => publishJournaledArtifactGroup(parent, binding, ticket, slots)).toThrow("artifact_group_unpublished");
		expect(Buffer.compare(await Bun.file(journalFile).bytes(), journalBytes)).toBe(0);
		expect(inspectJournaledArtifactGroup(parent, binding, ticket).status).toBe("uncommitted");
		expect(fs.existsSync(path.join(shard, "1.ref"))).toBe(false);
		expect(publishArtifactGroup(parent, binding, [first]).start).toBe(4);
	});

	for (const [stop, visibility] of [
		["0.ref", "unpublished"],
		["0.commit", "unknown"],
	] as const) {
		it.serial(`rejects a gap occupied just after ${stop} without undoing publication`, async () => {
			const { parent, binding } = await setup();
			const slots = [first, null];
			const ticket = createArtifactAttemptTicket(binding, slots);
			const shard = shardPath(binding, 0);
			const stray = path.join(shard, "1.body");
			const publish = ManagedSessionDescendantStore.prototype.publishImmutableArtifact;
			vi.spyOn(ManagedSessionDescendantStore.prototype, "publishImmutableArtifact").mockImplementation(function (
				this: ManagedSessionDescendantStore,
				leaf,
				bytes,
			) {
				const result = publish.call(this, leaf, bytes);
				if (leaf === stop) fs.closeSync(fs.openSync(stray, "wx", 0o600));
				return result;
			});
			expect(() => publishJournaledArtifactGroup(parent, binding, ticket, slots)).toThrow(
				`artifact_group_${visibility}`,
			);
			expect(fs.existsSync(stray)).toBe(true);
			expect(fs.existsSync(path.join(shard, "0.commit"))).toBe(stop === "0.commit");
			expect(inspectJournaledArtifactGroup(parent, binding, ticket).status).toBe("unknown");
		});
	}

	it.serial("retains committed evidence after an uncertain final commit failure", async () => {
		const { parent, binding } = await setup();
		const slots = [first, second];
		const ticket = createArtifactAttemptTicket(binding, slots);
		const shard = shardPath(binding, 0);
		const proto = ManagedSessionDescendantStore.prototype;
		const publish = proto.publishImmutableArtifact;
		vi.spyOn(proto, "publishImmutableArtifact").mockImplementation(function (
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
			publishJournaledArtifactGroup(parent, binding, ticket, slots);
		} catch (error) {
			failure = error;
		}
		vi.restoreAllMocks();
		expect(failure).toBeInstanceOf(ArtifactGroupPublicationError);
		expect(failure).toMatchObject({
			visibility: "unknown",
			transaction: { generation: binding.generation, group: ticket.group, start: 0, count: 2 },
		});
		const journalFile = journalFilePath(parent.dir, ticket.group);
		expect(fs.existsSync(journalFile)).toBe(true);
		expect(fs.existsSync(path.join(shard, "0.commit"))).toBe(true);
		const journalBytes = await Bun.file(journalFile).bytes();
		const before = snapshotTree(parent.dir);
		const inspection = inspectJournaledArtifactGroup(parent, binding, ticket);
		expect(inspection.status).toBe("committed");
		if (inspection.status === "committed") {
			expect(inspection.transaction).toEqual({
				generation: binding.generation,
				group: ticket.group,
				start: 0,
				count: 2,
			});
			expect(inspection.items.map(item => item.id)).toEqual([0, 1]);
		}
		expect(snapshotTree(parent.dir)).toEqual(before);
		expect(Buffer.compare(await Bun.file(journalFile).bytes(), journalBytes)).toBe(0);
		expect(publishArtifactGroup(parent, binding, [first]).start).toBe(2);
	});

	it.serial("returns unknown after the journal is replaced by another attempt's record", async () => {
		const { parent, binding } = await setup();
		const slots = [first, second];
		const firstTicket = createArtifactAttemptTicket(binding, slots);
		const secondTicket = createArtifactAttemptTicket(binding, slots);
		publishJournaledArtifactGroup(parent, binding, firstTicket, slots);
		const secondIdentity = publishJournaledArtifactGroup(parent, binding, secondTicket, slots);
		const firstJournal = journalFilePath(parent.dir, firstTicket.group);
		const secondJournal = journalFilePath(parent.dir, secondTicket.group);
		const secondBytes = await Bun.file(secondJournal).bytes();
		const originalStat = await fsp.stat(firstJournal, { bigint: true });
		await replaceLeaf(firstJournal, secondBytes);
		expect((await fsp.stat(firstJournal, { bigint: true })).ino).not.toBe(originalStat.ino);
		const before = snapshotTree(parent.dir);
		const replaced = inspectJournaledArtifactGroup(parent, binding, firstTicket);
		expect(replaced).toEqual({ status: "unknown" });
		expect(snapshotTree(parent.dir)).toEqual(before);
		expect(Buffer.compare(await Bun.file(firstJournal).bytes(), secondBytes)).toBe(0);
		const secondInspection = inspectJournaledArtifactGroup(parent, binding, secondTicket);
		expect(secondInspection.status).toBe("committed");
		if (secondInspection.status === "committed") expect(secondInspection.transaction).toEqual(secondIdentity);
	});

	it.serial("refuses redirection to an empty range even with a recomputed public checksum", async () => {
		const { parent, binding } = await setup();
		const slots = [first, ...Array<null>(64).fill(null)];
		const ticket = createArtifactAttemptTicket(binding, slots);
		publishJournaledArtifactGroup(parent, binding, ticket, slots);
		expect(inspectJournaledArtifactGroup(parent, binding, ticket).status).toBe("committed");
		expect(fs.existsSync(shardPath(binding, 64))).toBe(false);
		const file = journalFilePath(parent.dir, ticket.group);
		const original = await Bun.file(file).text();
		expect(original).not.toContain(ticket.journalKey);
		const { version, transaction, slots: manifest } = JSON.parse(original);
		const record = { version, transaction: { ...transaction, start: 128 }, slots: manifest };
		const checksum = createHash("sha256").update(JSON.stringify(record)).digest("hex");
		for (const auth of [{ checksum }, { mac: checksum }]) {
			await fsp.writeFile(file, JSON.stringify({ ...record, ...auth }));
			expect(inspectJournaledArtifactGroup(parent, binding, ticket)).toEqual({ status: "unknown" });
		}
	});

	it.serial("returns unknown for corrupted journal bytes without repairing them", async () => {
		const { parent, binding } = await setup();
		const slots = [first, second];
		const ticket = createArtifactAttemptTicket(binding, slots);
		publishJournaledArtifactGroup(parent, binding, ticket, slots);
		const journalFile = journalFilePath(parent.dir, ticket.group);
		const bytes = await Bun.file(journalFile).bytes();
		const corrupted = Buffer.from(bytes);
		const last = corrupted.length - 1;
		corrupted[last] = corrupted[last] === 0x7d ? 0x5d : corrupted[last]! ^ 1;
		await fsp.writeFile(journalFile, corrupted);
		const before = snapshotTree(parent.dir);
		const result = inspectJournaledArtifactGroup(parent, binding, ticket);
		expect(result).toEqual({ status: "unknown" });
		expect(snapshotTree(parent.dir)).toEqual(before);
		expect(Buffer.compare(await Bun.file(journalFile).bytes(), corrupted)).toBe(0);
	});

	it.serial("returns unknown when the journal is replaced during revalidation", async () => {
		const { parent, binding } = await setup();
		const slots = [first, second];
		const ticket = createArtifactAttemptTicket(binding, slots);
		publishJournaledArtifactGroup(parent, binding, ticket, slots);
		const journalFile = journalFilePath(parent.dir, ticket.group);
		const originalBytes = await Bun.file(journalFile).bytes();
		const replacement = Buffer.from(originalBytes);
		// Identical bytes must not disguise the changed journal generation.
		const temporary = `${journalFile}.delayed`;
		await fsp.writeFile(temporary, replacement, { mode: 0o600 });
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
				fs.renameSync(temporary, journalFile);
			}
			return result;
		});
		const result = inspectJournaledArtifactGroup(parent, binding, ticket);
		vi.restoreAllMocks();
		expect(mutated).toBe(true);
		expect(result).toEqual({ status: "unknown" });
		expect(Buffer.compare(await Bun.file(journalFile).bytes(), replacement)).toBe(0);
	});

	it.serial("inspects a journaled group read-only without enumeration or recovery", async () => {
		const { parent, binding } = await setup();
		const slots: (ArtifactGroupBody | null)[] = [first, null, second];
		const ticket = createArtifactAttemptTicket(binding, slots);
		publishJournaledArtifactGroup(parent, binding, ticket, slots);
		const before = snapshotTree(parent.dir);
		const open = vi.spyOn(fs, "opendirSync");
		const list = vi.spyOn(fs, "readdirSync");
		const retain = vi.spyOn(ManagedSessionDescendantStore.prototype, "retainExistingSubtree");
		const openBucket = vi.spyOn(ManagedSessionDescendantStore.prototype, "openArtifactBucketForPublication");
		const publish = vi.spyOn(ManagedSessionDescendantStore.prototype, "publishImmutableArtifact");
		const result = inspectJournaledArtifactGroup(parent, binding, ticket);
		expect(result.status).toBe("committed");
		if (result.status === "committed") {
			expect(result.items.map(({ id, tool, untrusted }) => [id, tool, untrusted])).toEqual([
				[0, "bash", false],
				[2, "ssh", true],
			]);
		}
		expect(open).not.toHaveBeenCalled();
		expect(list).not.toHaveBeenCalled();
		expect(retain).not.toHaveBeenCalled();
		expect(openBucket).not.toHaveBeenCalled();
		expect(publish).not.toHaveBeenCalled();
		vi.restoreAllMocks();
		expect(snapshotTree(parent.dir)).toEqual(before);
	});

	for (const stage of STAGES) {
		it.serial(
			`inspects a pre-issued ticket after a child is killed following ${stage}`,
			async () => {
				const { parent, binding } = await setup();
				const slots = [first, second];
				const ticket = createArtifactAttemptTicket(binding, slots);
				const stopAt = stage === "journal" ? journalName(ticket.group) : stage;
				const child = Bun.spawnSync(
					[
						process.execPath,
						"--no-env-file",
						"-e",
						`
				import {publishJournaledArtifactGroup} from "./artifact-group-store";
				import {ManagedSessionDescendantStore,managedDirectoryRoot} from "./managed-session-storage";
				const dir = process.env.OWNER;
				const owner = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
				const binding = JSON.parse(process.env.BINDING,(key,value)=>key==="dev"||key==="ino"?BigInt(value):value);
				const ticket = JSON.parse(process.env.TICKET);
				const proto = ManagedSessionDescendantStore.prototype;
				const publish = proto.publishImmutableArtifact;
				proto.publishImmutableArtifact = function(name, bytes) {
					if (process.env.STOP_AT === "before-journal") process.kill(process.pid, "SIGKILL");
					const receipt = publish.call(this, name, bytes);
					if (name === process.env.STOP_AT) process.kill(process.pid, "SIGKILL");
					return receipt;
				};
				publishJournaledArtifactGroup(owner, binding, ticket, [{tool:"bash",bytes:Buffer.from("left")},{tool:"ssh",bytes:Buffer.from("right")}]);
			`,
					],
					{
						cwd: path.join(import.meta.dir, "../src/session/internal"),
						env: {
							...process.env,
							OWNER: parent.dir,
							STOP_AT: stopAt,
							BINDING: bindingEnv(binding),
							TICKET: JSON.stringify(ticket),
						},
						timeout: 8000,
					},
				);
				if (child.signalCode !== "SIGKILL")
					throw new Error(`unexpected child exit ${child.exitCode}: ${child.stderr.toString()}`);
				const journalFile = journalFilePath(parent.dir, ticket.group);
				if (stage === "before-journal") {
					expect(fs.existsSync(journalFile)).toBe(false);
					expect(inspectJournaledArtifactGroup(parent, binding, ticket)).toEqual({ status: "unknown" });
					expect(publishArtifactGroup(parent, binding, [first]).start).toBe(2);
					return;
				}
				expect(fs.existsSync(journalFile)).toBe(true);
				const shard = shardPath(binding, 0);
				if (stage === "journal") expect(fs.existsSync(path.join(shard, "0.intent"))).toBe(false);
				else expect(fs.existsSync(path.join(shard, stage))).toBe(true);
				if (stage !== "0.commit") expect(fs.existsSync(path.join(shard, "0.commit"))).toBe(false);

				const inspection = inspectJournaledArtifactGroup(parent, binding, ticket);
				if (stage === "0.commit") {
					expect(inspection.status).toBe("committed");
					if (inspection.status !== "committed") throw new Error("expected committed after the commit marker");
					expect(inspection.transaction).toEqual({
						generation: binding.generation,
						group: ticket.group,
						start: 0,
						count: 2,
					});
					expect(inspection.items.map(({ id, tool, untrusted }) => [id, tool, untrusted])).toEqual([
						[0, "bash", false],
						[1, "ssh", true],
					]);
				} else {
					expect(inspection.status).toBe("uncommitted");
					if (inspection.status !== "uncommitted") throw new Error(`expected uncommitted after ${stage}`);
					expect(inspection.transaction).toEqual({
						generation: binding.generation,
						group: ticket.group,
						start: 0,
						count: 2,
					});
				}
				for (const [id, body] of [first, second].entries()) {
					const found = readCommittedArtifact(parent, binding, id);
					if (stage === "0.commit") expect(found?.bytes).toEqual(body.bytes);
					else expect(found).toBeNull();
				}
				expect(publishArtifactGroup(parent, binding, [first]).start).toBe(2);
			},
			15000,
		);
	}

	it.serial(
		"allows only one process to win a journaled publication and preserves that winner on resubmission",
		async () => {
			const { parent, binding } = await setup();
			const slots = [first, second];
			const ticket = createArtifactAttemptTicket(binding, slots);
			const raceDir = await fsp.mkdtemp(path.join(os.tmpdir(), "attempt-race-"));
			const readyA = path.join(raceDir, "a.ready");
			const readyB = path.join(raceDir, "b.ready");
			const go = path.join(raceDir, "go");
			const script = `
				import * as fs from "node:fs";
				import {publishJournaledArtifactGroup} from "./artifact-group-store";
				import {ManagedSessionDescendantStore,managedDirectoryRoot} from "./managed-session-storage";
				const dir = process.env.OWNER;
				const owner = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
				const binding = JSON.parse(process.env.BINDING,(key,value)=>key==="dev"||key==="ino"?BigInt(value):value);
				const ticket = JSON.parse(process.env.TICKET);
				const proto = ManagedSessionDescendantStore.prototype;
				const publish = proto.publishImmutableArtifact;
				proto.publishImmutableArtifact = function(name,bytes) {
					proto.publishImmutableArtifact = publish;
					fs.closeSync(fs.openSync(process.env.READY, 'wx'));
					const deadline = Date.now() + 10000;
					while (!fs.existsSync(process.env.GO)) {
						if (Date.now() > deadline) throw new Error("writer barrier timed out");
						Bun.sleepSync(5);
					}
					return publish.call(this,name,bytes);
				};
				try {
					const result = publishJournaledArtifactGroup(owner, binding, ticket, [{tool:"bash",bytes:Buffer.from("left")},{tool:"ssh",bytes:Buffer.from("right")}]);
					fs.writeSync(1, JSON.stringify({ok:true,result}));
				} catch (error) {
					fs.writeSync(1, JSON.stringify({ok:false,message:error instanceof Error?error.message:String(error)}));
				}
			`;
			const spawnChild = (ready: string) =>
				Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
					cwd: path.join(import.meta.dir, "../src/session/internal"),
					env: {
						...process.env,
						OWNER: parent.dir,
						BINDING: bindingEnv(binding),
						TICKET: JSON.stringify(ticket),
						READY: ready,
						GO: go,
					},
					stdout: "pipe",
					stderr: "pipe",
				});
			const children = [spawnChild(readyA)];
			try {
				// Serialize only reservation. Both processes must reach the same
				// no-replace journal publication before either is allowed to link.
				const deadline = Date.now() + 8000;
				for (const ready of [readyA, readyB]) {
					if (ready === readyB) children.push(spawnChild(readyB));
					while (!fs.existsSync(ready)) {
						if (Date.now() > deadline) throw new Error("race children did not become ready");
						await Bun.sleep(10);
					}
				}
				await fsp.writeFile(go, "");
				const outcomes = await Promise.all(
					children.map(async child => {
						const [stdout, stderr] = await Promise.all([
							new Response(child.stdout).text(),
							new Response(child.stderr).text(),
						]);
						const exitCode = await child.exited;
						return { stdout, stderr, exitCode };
					}),
				);
				const parsed = outcomes.map(({ stdout, stderr, exitCode }) => {
					if (exitCode !== 0) throw new Error(`race child exited ${exitCode}: ${stderr}`);
					if (!stdout.trim()) throw new Error(`race child produced no output: ${stderr}`);
					return JSON.parse(stdout) as {
						ok: boolean;
						result?: ArtifactGroupIdentity;
						message?: string;
					};
				});
				const winners = parsed.filter(outcome => outcome.ok);
				const losers = parsed.filter(outcome => !outcome.ok);
				expect(winners).toHaveLength(1);
				expect(losers).toHaveLength(1);
				expect(losers[0]!.message).toBe("artifact_group_unpublished");
				const winner = winners[0]!.result;
				if (!winner) throw new Error("race winner did not return an identity");
				expect(winner).toMatchObject({
					generation: binding.generation,
					group: ticket.group,
					count: 2,
				});

				const journalFile = journalFilePath(parent.dir, ticket.group);
				const journalBytes = await Bun.file(journalFile).bytes();
				const journalStat = await fsp.stat(journalFile, { bigint: true });
				const inspection = inspectJournaledArtifactGroup(parent, binding, ticket);
				expect(inspection.status).toBe("committed");
				if (inspection.status !== "committed") throw new Error("expected race winner committed");
				expect(inspection.transaction).toEqual(winner);
				expect(inspection.items.map(item => item.id)).toEqual([winner.start, winner.start + 1]);
				expect(readCommittedArtifact(parent, binding, winner.start)?.bytes).toEqual(first.bytes);
				expect(readCommittedArtifact(parent, binding, winner.start + 1)?.bytes).toEqual(second.bytes);

				expect([0, 2]).toContain(winner.start);
				const loser = winner.start === 0 ? 2 : 0;
				for (const leaf of ["intent", "ref", "body", "commit"]) {
					expect(fs.existsSync(path.join(shardPath(binding, loser), `${loser}.${leaf}`))).toBe(false);
				}
				let resubmission: unknown;
				try {
					publishJournaledArtifactGroup(parent, binding, ticket, slots);
				} catch (error) {
					resubmission = error;
				}
				expect(resubmission).toBeInstanceOf(ArtifactGroupPublicationError);
				expect(resubmission).toMatchObject({
					visibility: "unpublished",
					transaction: { generation: binding.generation, group: ticket.group, count: 2 },
				});
				expect(Buffer.compare(await Bun.file(journalFile).bytes(), journalBytes)).toBe(0);
				expect((await fsp.stat(journalFile, { bigint: true })).ino).toBe(journalStat.ino);
				const reinspection = inspectJournaledArtifactGroup(parent, binding, ticket);
				expect(reinspection.status).toBe("committed");
				if (reinspection.status === "committed") expect(reinspection.transaction).toEqual(winner);
			} finally {
				for (const child of children) {
					if (child.exitCode === null && child.signalCode === null) child.kill();
				}
				await fsp.rm(raceDir, { recursive: true, force: true });
			}
		},
		20000,
	);
});
