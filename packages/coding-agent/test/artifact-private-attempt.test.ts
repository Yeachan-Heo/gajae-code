import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import {
	type ArtifactGroupBody,
	inspectPrivateArtifactAttempt,
	publishPrivateArtifactAttempt,
	readCommittedArtifact,
} from "../src/session/internal/artifact-group-store";
import { issueArtifactSession } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const session = "ticket-session";
const stores: ManagedSessionDescendantStore[] = [];
const roots: string[] = [];
const slots = [{ tool: "bash", bytes: Buffer.from("sample") }, null];
function store(directory?: string) {
	const dir = directory ?? fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "private-attempt-"));
	if (!directory) roots.push(dir);
	const root = managedDirectoryRoot(dir);
	const result = new ManagedSessionDescendantStore(
		root,
		dir,
		undefined,
		undefined,
		undefined,
		root,
		directory ? "read-only" : "read-write",
	);
	stores.push(result);
	return result;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const handle of stores.splice(0)) handle.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function setup() {
	const parent = store(),
		witness = store();
	const binding = await issueArtifactSession(parent, witness, session);
	const { generation } = binding;
	const attempt: string = crypto.randomUUID();
	const publish = (id = attempt, input: readonly (ArtifactGroupBody | null)[] = slots) =>
		publishPrivateArtifactAttempt(parent, witness, session, generation, id, input);
	const ticket = (id = attempt) => {
		const scope = crypto
			.createHash("sha256")
			.update(JSON.stringify(["artifact-private-attempt:v1", session, generation, id]))
			.digest("hex");
		return path.join(witness.dir, "+0.shards", ...scope.slice(0, 12).match(/../g)!, `${BigInt(`0x${scope}`)}.intent`);
	};
	const readers = () => {
		const local = store(parent.dir),
			proof = store(witness.dir);
		return (id = attempt) => inspectPrivateArtifactAttempt(local, proof, session, generation, id);
	};
	const counts = async () =>
		Promise.all(
			[path.join(binding.control.canonicalPath, "next-id"), path.join(witness.dir, "next-id")].map(async file =>
				Buffer.from(await Bun.file(file).bytes()).readBigUInt64BE(4),
			),
		);
	return { parent, witness, binding, generation, attempt, publish, ticket, readers, counts };
}

describe.skipIf(process.platform !== "linux")("private artifact attempts", () => {
	it.serial("captures inputs once and excludes changed duplicates before reserving", async () => {
		const f = await setup();
		const supplied = Buffer.from("original");
		let reads = 0;
		const first = f.publish(f.attempt, [
			{
				tool: "ssh",
				get bytes() {
					reads++;
					return supplied;
				},
			},
			null,
			{
				tool: "bash",
				get bytes() {
					supplied.fill(0);
					return Buffer.from("end");
				},
			},
		]);
		expect(reads).toBe(1);
		expect(readCommittedArtifact(f.parent, f.binding, first.start)?.bytes).toEqual(Buffer.from("original"));
		const ticket = Buffer.from(await Bun.file(f.ticket()).bytes());
		expect(ticket.length).toBe(136);
		expect(fs.lstatSync(f.ticket()).mode & 0o777).toBe(0o600);
		expect(() => f.publish()).toThrow("already_exists");
		expect(await f.counts()).toEqual([3n, 3n]);
		expect(Buffer.from(await Bun.file(f.ticket()).bytes()).equals(ticket)).toBe(true);
		const other = crypto.randomUUID();
		const second = f.publish(other);
		expect(second.start).toBe(3);
		expect(await f.counts()).toEqual([5n, 5n]);
		f.parent.close();
		f.witness.close();
		const recovery = vi.spyOn(native, "openRecoveryFsRootExpected");
		const inspect = f.readers();
		const result = inspect();
		expect(result.status).toBe("committed");
		if (result.status !== "committed") throw new Error("expected_commit");
		expect(result.transaction).toEqual(first);
		expect(result.items.map(item => item.id)).toEqual([0, 2]);
		expect(inspect(other)).toMatchObject({ status: "committed", transaction: second });
		expect(inspect(crypto.randomUUID())).toEqual({ status: "unknown" });
		expect(recovery).not.toHaveBeenCalled();
		const secret = ticket.subarray(72, 104);
		expect(JSON.stringify(result).includes(secret.toString("hex"))).toBe(false);
		for (const entry of fs.readdirSync(f.parent.dir, { recursive: true, encoding: "utf8" })) {
			const file = path.join(f.parent.dir, entry);
			if (!fs.lstatSync(file).isFile()) continue;
			const bytes = Buffer.from(await Bun.file(file).bytes());
			expect(bytes.includes(secret) || bytes.includes(secret.toString("hex"))).toBe(false);
		}
	});

	it("rejects invalid inputs and stale issuance before creating a ticket", async () => {
		const f = await setup();
		for (const invalid of ["", "../0", `${f.attempt}\n`, "a".repeat(128)])
			expect(() => f.publish(invalid)).toThrow("invalid_private_artifact_attempt");
		expect(() => f.publish(f.attempt, [])).toThrow("invalid_artifact_id_count");
		expect(() => publishPrivateArtifactAttempt(f.parent, f.witness, "wrong", f.generation, f.attempt, slots)).toThrow(
			"artifact_issuance_invalid",
		);
		expect(() =>
			publishPrivateArtifactAttempt(f.parent, f.witness, session, crypto.randomUUID(), f.attempt, slots),
		).toThrow("artifact_issuance_changed");
		expect(fs.existsSync(path.join(f.witness.dir, "+0.shards"))).toBe(false);
		expect(await f.counts()).toEqual([0n, 0n]);
	});

	for (const change of ["misplaced", "damaged", "oversized", "hardlinked", "missing", "replaced issuance"]) {
		it(`preserves evidence and refuses a ${change} record`, async () => {
			const f = await setup();
			f.publish();
			const file = f.ticket();
			const inspect = f.readers();
			if (change === "missing") fs.unlinkSync(file);
			else if (change === "hardlinked") fs.linkSync(file, `${file}.peer`);
			else if (change === "replaced issuance") {
				const receipt = path.join(f.witness.dir, "artifact-issuance");
				await Bun.write(`${receipt}.next`, await Bun.file(receipt).bytes());
				fs.chmodSync(`${receipt}.next`, 0o600);
				fs.renameSync(`${receipt}.next`, receipt);
			} else {
				const other = crypto.randomUUID();
				if (change === "misplaced") f.publish(other);
				const bytes = Buffer.from(await Bun.file(change === "misplaced" ? f.ticket(other) : file).bytes());
				if (change === "damaged") bytes[80] = bytes.readUInt8(80) ^ 1;
				await Bun.write(file, change === "oversized" ? Buffer.concat([bytes, Buffer.alloc(1)]) : bytes);
				fs.chmodSync(file, 0o600);
			}
			const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
			expect(inspect()).toEqual({ status: "unknown" });
			expect(fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })?.ctimeNs).toBe(before?.ctimeNs);
		});
	}

	it.serial("refuses a ticket inode change while inspecting the group", async () => {
		const f = await setup();
		f.publish();
		const inspect = f.readers();
		const file = f.ticket();
		fs.copyFileSync(file, `${file}.next`, fs.constants.COPYFILE_EXCL);
		const proto = ManagedSessionDescendantStore.prototype;
		const read = proto.readRangeExpectedSync;
		let swapped = false;
		vi.spyOn(proto, "readRangeExpectedSync").mockImplementation(function (
			this: ManagedSessionDescendantStore,
			...args: Parameters<typeof read>
		) {
			const result = read.apply(this, args);
			if (!swapped && args[0] === "0.body") {
				fs.renameSync(`${file}.next`, file);
				swapped = true;
			}
			return result;
		});
		expect(inspect()).toEqual({ status: "unknown" });
		expect(swapped).toBe(true);
		expect(await f.counts()).toEqual([2n, 2n]);
	});

	for (const stage of ["ticket", "before commit", "after commit"]) {
		it.serial(`refuses a byte-identical ticket replacement ${stage}`, async () => {
			const f = await setup();
			const file = f.ticket();
			const proto = ManagedSessionDescendantStore.prototype;
			const publish = proto.publishImmutableArtifact;
			let swapped = false;
			vi.spyOn(proto, "publishImmutableArtifact").mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof publish>
			) {
				const stat = publish.apply(this, args);
				if (
					(stage === "ticket" && path.join(this.dir, args[0]) === file) ||
					(stage === "before commit" && args[0] === "0.ref") ||
					(stage === "after commit" && args[0] === "0.commit")
				) {
					fs.copyFileSync(file, `${file}.next`, fs.constants.COPYFILE_EXCL);
					fs.renameSync(`${file}.next`, file);
					swapped = true;
				}
				return stat;
			});
			expect(() => f.publish()).toThrow(
				stage === "ticket"
					? "artifact_group_identity_changed"
					: stage === "before commit"
						? "artifact_group_unpublished"
						: "artifact_group_unknown",
			);
			expect(swapped).toBe(true);
			expect(await f.counts()).toEqual(stage === "ticket" ? [0n, 0n] : [2n, 2n]);
			expect(f.readers()().status).toBe(
				stage === "ticket" ? "unknown" : stage === "before commit" ? "uncommitted" : "committed",
			);
		});
	}
});
