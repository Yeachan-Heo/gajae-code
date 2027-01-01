import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ArtifactGroupBody,
	type HostedArtifactAttemptTarget,
	inspectHostedArtifactAttempt,
	inspectHostedWriterWork,
	inspectPrivateArtifactAttempt,
	openHostedWorkerPublisher,
	publishHostedArtifactAttempt,
} from "../src/session/internal/artifact-group-store";
import {
	createHostedArtifactSession,
	type HostedArtifactTarget,
	inspectHostedArtifactSession,
	reserveHostedArtifactIds,
} from "../src/session/internal/artifact-host-checkpoint";
import { readArtifactSessionReceipt } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const slots: readonly (ArtifactGroupBody | null)[] = [{ tool: "bash", bytes: Buffer.from("sample") }, null];

function temporaryRoot(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	roots.push(dir);
	return dir;
}

function openStore(dir: string): ManagedSessionDescendantStore {
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(store);
	return store;
}

interface Fixture {
	dirs: { host: string; parent: string; witness: string; transcripts: string };
	target: HostedArtifactTarget;
	generation: string;
	local: string;
	witness: string;
}

async function issuedFixture(): Promise<Fixture> {
	const dirs = {
		host: temporaryRoot("hosted-attempt-host-"),
		parent: temporaryRoot("hosted-attempt-parent-"),
		witness: temporaryRoot("hosted-attempt-witness-"),
		transcripts: temporaryRoot("hosted-attempt-transcripts-"),
	};
	const sessionId = "host-attempt";
	const target: HostedArtifactTarget = {
		host: openStore(dirs.host),
		parent: openStore(dirs.parent),
		witness: openStore(dirs.witness),
		transcripts: openStore(dirs.transcripts),
		sessionId,
		name: "time_host-attempt.jsonl",
	};
	await createHostedArtifactSession(target, temporaryRoot("hosted-attempt-cwd-"));
	return {
		dirs,
		target,
		generation: readArtifactSessionReceipt(target.parent, target.witness, sessionId).generation,
		local: path.join(dirs.parent, "artifacts-v2", "control", "next-id"),
		witness: path.join(dirs.witness, "next-id"),
	};
}

function attemptTarget(fixture: Fixture, attemptId = crypto.randomUUID()): HostedArtifactAttemptTarget {
	return { ...fixture.target, generation: fixture.generation, attemptId };
}

function nextId(file: string): number {
	return Number(fs.readFileSync(file).readBigUInt64BE(4));
}

function counters(fixture: Fixture): [number, number] {
	return [nextId(fixture.local), nextId(fixture.witness)];
}

function hostCount(fixture: Fixture): number {
	return nextId(path.join(fixture.dirs.host, "artifact-checkpoint"));
}

async function hostDigest(fixture: Fixture): Promise<string> {
	const hash = crypto.createHash("sha256");
	for (const entry of fs.readdirSync(fixture.dirs.host, { recursive: true, encoding: "utf8" }).sort()) {
		const file = path.join(fixture.dirs.host, entry);
		const stat = fs.lstatSync(file, { bigint: true });
		hash.update(`${entry}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\0`);
		if (stat.isFile()) hash.update(await Bun.file(file).bytes());
	}
	return hash.digest("hex");
}

async function plantCleanupEvidence(directory: string) {
	const cleanup = path.join(directory, ".gjc-replace-cleanup-unrelated");
	const remnant = path.join(directory, ".gjc-exact-unlink-placeholder-1-1");
	await Bun.write(cleanup, "peer", { mode: 0o600 });
	await Bun.write(remnant, "", { mode: 0o600 });
	const old = new Date(Date.now() - 60 * 60 * 1000);
	fs.utimesSync(remnant, old, old);
	return [cleanup, remnant].map(file => ({
		file,
		bytes: fs.readFileSync(file),
		ino: fs.statSync(file, { bigint: true }).ino,
	}));
}

function watchDirectoryScans(roots: readonly string[]) {
	const open = vi.spyOn(fs, "opendirSync");
	const list = vi.spyOn(fs, "readdirSync");
	const reap = vi.spyOn(fsp, "readdir");
	const scans = () =>
		[...open.mock.calls, ...list.mock.calls, ...reap.mock.calls]
			.map(([target]) => path.resolve(String(target)))
			.filter(target => roots.some(root => target === root || target.startsWith(`${root}${path.sep}`)));
	return { scans, open, reap };
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("hosted artifact attempts", () => {
	it("continues after host reservations across gaps and a shard boundary", async () => {
		const fixture = await issuedFixture();
		const target = attemptTarget(fixture);
		expect(await reserveHostedArtifactIds(fixture.target, 63)).toBe(0);
		const transaction = publishHostedArtifactAttempt(target, [
			{ tool: "bash", bytes: Buffer.from("left") },
			null,
			{ tool: "ssh", bytes: Buffer.from("right") },
		]);
		expect(transaction).toMatchObject({ generation: fixture.generation, start: 63, count: 3 });
		expect(hostCount(fixture)).toBe(66);
		expect(counters(fixture)).toEqual([66, 66]);
		expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
		const result = inspectHostedArtifactAttempt(target);
		expect(result.status).toBe("committed");
		if (result.status !== "committed") throw new Error("expected_commit");
		expect(result.transaction).toEqual(transaction);
		expect(result.items.map(item => [item.id, item.tool, item.untrusted])).toEqual([
			[63, "bash", false],
			[65, "ssh", true],
		]);
		expect(await reserveHostedArtifactIds(fixture.target, 2)).toBe(66);
		expect(hostCount(fixture)).toBe(68);
		expect(counters(fixture)).toEqual([68, 68]);
		expect(inspectHostedArtifactAttempt(target)).toEqual(result);
		expect(
			inspectPrivateArtifactAttempt(
				target.parent,
				target.witness,
				target.sessionId,
				target.generation,
				target.attemptId,
			),
		).toEqual({ status: "unknown" });
	});

	it("refuses a duplicate attempt id with changed input without moving counters", async () => {
		const fixture = await issuedFixture();
		const target = attemptTarget(fixture);
		const first = publishHostedArtifactAttempt(target, slots);
		expect(hostCount(fixture)).toBe(2);
		expect(counters(fixture)).toEqual([2, 2]);
		expect(() => publishHostedArtifactAttempt(target, [{ tool: "ssh", bytes: Buffer.from("changed") }])).toThrow(
			"already_exists",
		);
		expect(hostCount(fixture)).toBe(2);
		expect(counters(fixture)).toEqual([2, 2]);
		expect(inspectHostedArtifactAttempt(target)).toMatchObject({
			status: "committed",
			transaction: first,
			items: [{ id: 0 }],
		});
	});

	it("does not attach an earlier commit to a work slot even when all counters reach its end", async () => {
		const fixture = await issuedFixture();
		const target = attemptTarget(fixture);
		const writer = openHostedWorkerPublisher(target);
		try {
			const first = writer.publish(target.attemptId, slots);
			expect(first).toMatchObject({ start: 0, count: 2 });
			expect(() => writer.publish(target.attemptId, slots)).toThrow("already_exists");
		} finally {
			writer.close();
		}
		// Deliberately violate exclusive custody: an unrelated reservation lands
		// exactly at the recorded end, but the ticket still describes [0, 2).
		expect(await reserveHostedArtifactIds(fixture.target, 2)).toBe(2);
		expect(hostCount(fixture)).toBe(4);
		expect(counters(fixture)).toEqual([4, 4]);
		expect(inspectHostedArtifactAttempt(target)).toMatchObject({ status: "committed", transaction: { start: 0 } });
		expect(inspectHostedWriterWork({ ...fixture.target, generation: target.generation })).toEqual({
			status: "located",
			attemptId: target.attemptId,
			start: 2,
			count: 2,
			inspection: { status: "unknown" },
		});
	});

	it("reports unknown and refuses writes for a wrong generation or rolled-back counters", async () => {
		const fixture = await issuedFixture();
		const wrong = { ...attemptTarget(fixture), generation: crypto.randomUUID() };
		const hostBefore = await hostDigest(fixture);
		expect(inspectHostedArtifactAttempt(wrong)).toEqual({ status: "unknown" });
		expect(() => publishHostedArtifactAttempt(wrong, slots)).toThrow("artifact_issuance_changed");
		expect(await hostDigest(fixture)).toBe(hostBefore);
		expect(counters(fixture)).toEqual([0, 0]);

		expect(await reserveHostedArtifactIds(fixture.target, 2)).toBe(0);
		const past = [fixture.local, fixture.witness].map(file => fs.readFileSync(file));
		const committed = attemptTarget(fixture);
		const checkpoint = path.join(fixture.dirs.host, "artifact-checkpoint");
		const pastHost = await Bun.file(checkpoint).bytes();
		expect(publishHostedArtifactAttempt(committed, [...slots, null]).start).toBe(2);
		expect(inspectHostedArtifactAttempt(committed).status).toBe("committed");
		for (const [index, file] of [fixture.local, fixture.witness].entries()) fs.writeFileSync(file, past[index]);
		const rolledBack = await hostDigest(fixture);
		const target = attemptTarget(fixture);
		expect(inspectHostedArtifactAttempt(committed)).toEqual({ status: "unknown" });
		expect(() => publishHostedArtifactAttempt(target, slots)).toThrow("artifact_host_counter_mismatch");
		expect(await hostDigest(fixture)).toBe(rolledBack);
		expect(counters(fixture)).toEqual([2, 2]);
		// Even if all controls agree, this journal extends beyond their claimed range.
		await Bun.write(checkpoint, pastHost);
		expect(await inspectHostedArtifactSession(target)).toBe("verified");
		expect(inspectHostedArtifactAttempt(committed)).toEqual({ status: "unknown" });
	});

	it("refuses a stale publisher after a newer reservation advances the host", async () => {
		const fixture = await issuedFixture();
		const writer = openHostedWorkerPublisher(fixture.target);
		try {
			const first = writer.publish(crypto.randomUUID(), slots);
			expect(first).toMatchObject({ start: 0, count: 2 });
			expect(await reserveHostedArtifactIds(fixture.target, 2)).toBe(2);
			expect(hostCount(fixture)).toBe(4);
			expect(counters(fixture)).toEqual([4, 4]);
			const before = await hostDigest(fixture);
			expect(() => writer.publish(crypto.randomUUID(), slots)).toThrow("artifact_host_changed");
			expect(await hostDigest(fixture)).toBe(before);
			expect(inspectHostedWriterWork({ ...fixture.target, generation: fixture.generation })).toEqual({
				status: "unknown",
			});
		} finally {
			writer.close();
		}
	});

	it("reports worker work unknown after a counter rollback and keeps the rollback fenced", async () => {
		const fixture = await issuedFixture();
		const checkpoint = path.join(fixture.dirs.host, "artifact-checkpoint");
		const pastHost = await Bun.file(checkpoint).bytes();
		const past = [fixture.local, fixture.witness].map(file => fs.readFileSync(file));
		const writer = openHostedWorkerPublisher(fixture.target);
		try {
			const attempt = crypto.randomUUID();
			const transaction = writer.publish(attempt, slots);
			expect(transaction).toMatchObject({ start: 0, count: 2 });
			const target = { ...fixture.target, generation: fixture.generation, attemptId: attempt };
			expect(inspectHostedWriterWork({ ...fixture.target, generation: fixture.generation })).toMatchObject({
				status: "located",
				attemptId: attempt,
				start: 0,
				count: 2,
				inspection: { status: "committed", transaction },
			});
			for (const [index, file] of [fixture.local, fixture.witness].entries())
				fs.writeFileSync(file, past[index] as Buffer);
			expect(inspectHostedWriterWork({ ...fixture.target, generation: fixture.generation })).toEqual({
				status: "unknown",
			});
			expect(hostCount(fixture)).toBe(2);
			expect(counters(fixture)).toEqual([0, 0]);
			await Bun.write(checkpoint, pastHost);
			expect(await inspectHostedArtifactSession(fixture.target)).toBe("verified");
			expect(inspectHostedArtifactAttempt(target)).toEqual({ status: "unknown" });
			expect(inspectHostedWriterWork({ ...fixture.target, generation: fixture.generation })).toEqual({
				status: "located",
				attemptId: attempt,
				start: 0,
				count: 2,
				inspection: { status: "unknown" },
			});
		} finally {
			writer.close();
		}
	});

	it.serial("does not follow an intervening exchange after publishing the ticket", async () => {
		const fixture = await issuedFixture();
		const target = attemptTarget(fixture);
		const proto = ManagedSessionDescendantStore.prototype;
		const publish = proto.publishImmutableArtifact;
		let intervening: Promise<number> | undefined;
		vi.spyOn(proto, "publishImmutableArtifact").mockImplementationOnce(function (
			this: ManagedSessionDescendantStore,
			...args: Parameters<typeof publish>
		) {
			const result = publish.apply(this, args);
			intervening = reserveHostedArtifactIds(target, 3);
			return result;
		});
		expect(() => publishHostedArtifactAttempt(target, slots)).toThrow("artifact_host_changed");
		expect(await intervening).toBe(0);
		expect(hostCount(fixture)).toBe(3);
		expect(counters(fixture)).toEqual([3, 3]);
		expect(inspectHostedArtifactAttempt(target)).toEqual({ status: "unknown" });
		expect(() => publishHostedArtifactAttempt(target, slots)).toThrow("already_exists");
	});

	for (const stage of ["before commit", "after commit", "after final marker read"] as const) {
		it.serial(`refuses a host checkpoint replacement ${stage}`, async () => {
			const fixture = await issuedFixture();
			const target = attemptTarget(fixture);
			const checkpoint = path.join(fixture.dirs.host, "artifact-checkpoint");
			const proto = ManagedSessionDescendantStore.prototype;
			let swapped = false;
			function swap(): void {
				fs.copyFileSync(checkpoint, `${checkpoint}.next`, fs.constants.COPYFILE_EXCL);
				fs.chmodSync(`${checkpoint}.next`, 0o600);
				fs.renameSync(`${checkpoint}.next`, checkpoint);
				swapped = true;
			}
			if (stage === "after final marker read") {
				const read = proto.readRangeExpectedSync;
				vi.spyOn(proto, "readRangeExpectedSync").mockImplementation(function (
					this: ManagedSessionDescendantStore,
					...args: Parameters<typeof read>
				) {
					const result = read.apply(this, args);
					if (!swapped && args[0] === "0.commit") swap();
					return result;
				});
			} else {
				const publish = proto.publishImmutableArtifact;
				vi.spyOn(proto, "publishImmutableArtifact").mockImplementation(function (
					this: ManagedSessionDescendantStore,
					...args: Parameters<typeof publish>
				) {
					const stat = publish.apply(this, args);
					if (!swapped && args[0] === (stage === "before commit" ? "0.ref" : "0.commit")) swap();
					return stat;
				});
			}
			expect(() => publishHostedArtifactAttempt(target, [{ tool: "bash", bytes: Buffer.from("sample") }])).toThrow(
				stage === "before commit" ? "artifact_group_unpublished" : "artifact_group_unknown",
			);
			expect(swapped).toBe(true);
			expect(hostCount(fixture)).toBe(1);
			expect(counters(fixture)).toEqual([1, 1]);
			expect(inspectHostedArtifactAttempt(target).status).toBe(
				stage === "before commit" ? "uncommitted" : "committed",
			);
		});
	}

	it.serial("pins the single worker slot through inspection without listing or repairing the host", async () => {
		const fixture = await issuedFixture();
		const target = attemptTarget(fixture);
		const writer = openHostedWorkerPublisher(target);
		try {
			const work = path.join(fixture.dirs.host, "artifact-work");
			await plantCleanupEvidence(fixture.dirs.host);
			const { scans } = watchDirectoryScans([fixture.dirs.host]);
			const transaction = writer.publish(target.attemptId, slots);
			const view = { ...fixture.target, generation: target.generation };
			expect(inspectHostedWriterWork(view)).toMatchObject({
				status: "located",
				attemptId: target.attemptId,
				inspection: { status: "committed", transaction },
			});
			expect(scans()).toEqual([]);
			const proto = ManagedSessionDescendantStore.prototype;
			const read = proto.readRangeExpectedSync;
			let swapped = false;
			vi.spyOn(proto, "readRangeExpectedSync").mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof read>
			) {
				const result = read.apply(this, args);
				if (!swapped && args[0] === "0.commit") {
					fs.copyFileSync(work, `${work}.next`, fs.constants.COPYFILE_EXCL);
					fs.chmodSync(`${work}.next`, 0o600);
					fs.renameSync(`${work}.next`, work);
					swapped = true;
				}
				return result;
			});
			expect(inspectHostedWriterWork(view)).toEqual({ status: "unknown" });
			expect(swapped).toBe(true);
			expect(inspectHostedArtifactAttempt(target).status).toBe("committed");
		} finally {
			writer.close();
		}
	});

	it.serial("skips JS cleanup scans for hosted reservation exchanges after issuance", async () => {
		const fixture = await issuedFixture();
		const roots = [fixture.dirs.host, fixture.dirs.witness, path.dirname(fixture.local)];
		for (const key of ["host", "parent", "witness", "transcripts"] as const) fixture.target[key].close();
		const evidence = (await Promise.all(roots.map(plantCleanupEvidence))).flat();
		const { scans, open, reap } = watchDirectoryScans(roots);

		const reopened: Fixture = {
			...fixture,
			target: {
				host: openStore(fixture.dirs.host),
				parent: openStore(fixture.dirs.parent),
				witness: openStore(fixture.dirs.witness),
				transcripts: openStore(fixture.dirs.transcripts),
				sessionId: fixture.target.sessionId,
				name: fixture.target.name,
			},
		};
		const target = attemptTarget(reopened);
		const transaction = publishHostedArtifactAttempt(target, slots);
		expect(transaction.generation).toBe(fixture.generation);
		expect(transaction.start).toBe(0);
		expect(transaction.count).toBe(2);
		expect(hostCount(reopened)).toBe(2);
		expect(counters(reopened)).toEqual([2, 2]);
		expect(await inspectHostedArtifactSession(reopened.target)).toBe("verified");
		const committed = inspectHostedArtifactAttempt(target);
		expect(committed.status).toBe("committed");
		if (committed.status !== "committed") throw new Error("expected_commit");
		expect(committed.transaction).toEqual(transaction);
		expect(await reserveHostedArtifactIds(reopened.target, 2)).toBe(2);
		expect(hostCount(reopened)).toBe(4);
		expect(counters(reopened)).toEqual([4, 4]);
		expect(await inspectHostedArtifactSession(reopened.target)).toBe("verified");
		expect(inspectHostedArtifactAttempt(target)).toEqual(committed);
		expect(scans()).toEqual([]);
		for (const item of evidence) {
			expect(fs.readFileSync(item.file)).toEqual(item.bytes);
			expect(fs.statSync(item.file, { bigint: true }).ino).toBe(item.ino);
		}

		const checkpoint = reopened.target.host.readExpectedBounded("artifact-checkpoint", 128);
		if (!checkpoint) throw new Error("Missing host checkpoint");
		expect(() =>
			reopened.target.host.replaceExpected(
				"artifact-checkpoint",
				checkpoint.bytes,
				checkpoint,
				"artifact-id-control",
			),
		).toThrow("managed_replace_cleanup_receipt_invalid");
		expect(hostCount(reopened)).toBe(4);
		expect(counters(reopened)).toEqual([4, 4]);
		expect(open).toHaveBeenCalledWith(fixture.dirs.host);
		// Cold reconciliation feeds the reaper its prelisted names instead of
		// listing the root a second time from the asynchronous cleanup path.
		expect(reap).not.toHaveBeenCalledWith(fixture.dirs.host);
	});
});
