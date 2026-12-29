import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import {
	createArtifactAttemptTicket,
	inspectJournaledArtifactGroup,
	inspectJournaledArtifactGroupReadOnly,
	publishJournaledArtifactGroup,
} from "../src/session/internal/artifact-group-store";
import { issueArtifactSession, readArtifactSessionReceipt } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const session = "readonly_journal-01";
const slots = [{ tool: "ssh", bytes: Buffer.from("untrusted") }, null, { tool: "bash", bytes: Buffer.from("sample") }];

function newOwner(): ManagedSessionDescendantStore {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "readonly-journal-"));
	roots.push(root);
	return new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
}

// Include the recovery cursor and directory metadata without printing private file contents.
async function snapshot(root: string): Promise<string> {
	const hash = crypto.createHash("sha256");
	for (const name of fs.readdirSync(root, { recursive: true, encoding: "utf8", withFileTypes: false }).sort()) {
		const file = path.join(root, name);
		const stat = fs.lstatSync(file, { bigint: true });
		hash.update([name, stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"));
		if (stat.isFile()) hash.update(await Bun.file(file).bytes());
	}
	return hash.digest("hex");
}

async function setup() {
	const local = newOwner();
	const witness = newOwner();
	try {
		const binding = await issueArtifactSession(local, witness, session);
		const counter = path.join(witness.dir, "next-id");
		const previous = await Bun.file(counter).bytes();
		const ticket = createArtifactAttemptTicket(binding, slots);
		const transaction = publishJournaledArtifactGroup(local, binding, ticket, slots);
		const bucket = path.join(binding.payload.canonicalPath, "+0.shards/00/00/00/00/00/00");
		const snapshotBoth = () => Promise.all([snapshot(local.dir), snapshot(witness.dir)]);
		const open = () => {
			const { owner, witness: proof } = binding;
			if (!proof) throw new Error("missing_witness");
			const parent = new ManagedSessionDescendantStore(
				owner,
				owner.canonicalPath,
				undefined,
				undefined,
				undefined,
				owner,
				"read-only",
			);
			const reader = new ManagedSessionDescendantStore(
				proof,
				proof.canonicalPath,
				undefined,
				undefined,
				undefined,
				proof,
				"read-only",
			);
			const receipt = readArtifactSessionReceipt(parent, reader, session);
			return {
				parent,
				receipt,
				inspect: (expected = ticket) => inspectJournaledArtifactGroupReadOnly(parent, receipt, expected),
				close: () => {
					reader.close();
					parent.close();
				},
			};
		};
		return { ticket, transaction, bucket, counter, previous, snapshotBoth, open };
	} finally {
		local.close();
		witness.close();
	}
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("read-only artifact journal inspection", () => {
	it.serial(
		"verifies the exact group and preserves both trees without opening recovery or granting write authority",
		async () => {
			const fixture = await setup();
			const before = await fixture.snapshotBoth();
			const recovery = vi.spyOn(native, "openRecoveryFsRootExpected");
			const { parent, receipt, inspect, close } = fixture.open();
			try {
				const result = inspect();
				expect(result.status).toBe("committed");
				if (result.status !== "committed") throw new Error("expected_committed");
				expect(result.transaction).toEqual(fixture.transaction);
				expect(result.items.map(({ id, tool, size, untrusted }) => [id, tool, size, untrusted])).toEqual([
					[0, "ssh", 9, true],
					[2, "bash", 6, false],
				]);
				expect(JSON.stringify(result).includes(fixture.ticket.journalKey)).toBe(false);
				expect(inspect(createArtifactAttemptTicket(receipt, slots))).toEqual({ status: "unknown" });
				expect(inspect({ ...fixture.ticket, journalKey: "0".repeat(64) })).toEqual({ status: "unknown" });
				expect(inspectJournaledArtifactGroup(parent, receipt, fixture.ticket)).toEqual({ status: "unknown" });
				expect(() => publishJournaledArtifactGroup(parent, receipt, fixture.ticket, slots)).toThrow(
					"managed_store_read_only",
				);
			} finally {
				close();
			}
			expect(recovery).not.toHaveBeenCalled();
			expect(await fixture.snapshotBoth()).toEqual(before);
		},
	);

	it.serial("refuses a witness rewind after the final journal read", async () => {
		const fixture = await setup();
		const recovery = vi.spyOn(native, "openRecoveryFsRootExpected");
		const { parent, inspect, close } = fixture.open();
		try {
			const before = await snapshot(parent.dir);
			const replacement = `${fixture.counter}.previous`;
			await Bun.write(replacement, fixture.previous);
			fs.chmodSync(replacement, 0o600);
			const previousInode = fs.statSync(replacement, { bigint: true }).ino;
			const journal = `${BigInt(`0x${fixture.ticket.group.replaceAll("-", "")}`)}.intent`;
			const proto = ManagedSessionDescendantStore.prototype;
			const read = proto.readRangeExpectedSync;
			let reads = 0;
			vi.spyOn(proto, "readRangeExpectedSync").mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof read>
			) {
				const result = read.apply(this, args);
				if (args[0] === journal && ++reads === 2) fs.renameSync(replacement, fixture.counter);
				return result;
			});
			expect(inspect().status).toBe("unknown");
			expect(reads).toBe(2);
			expect(recovery).not.toHaveBeenCalled();
			expect(fs.statSync(fixture.counter, { bigint: true }).ino).toBe(previousInode);
			expect(await Bun.file(fixture.counter).bytes()).toEqual(fixture.previous);
			expect(await snapshot(parent.dir)).toBe(before);
		} finally {
			close();
		}
	});

	for (const cause of ["missing commit", "occupied gap", "changed body", "rewound witness"] as const) {
		it(`preserves the observed evidence after ${cause}`, async () => {
			const fixture = await setup();
			const { inspect, close } = fixture.open();
			try {
				if (cause === "missing commit") fs.unlinkSync(path.join(fixture.bucket, "0.commit"));
				else {
					const file =
						cause === "rewound witness"
							? fixture.counter
							: path.join(fixture.bucket, cause === "occupied gap" ? "1.body" : "0.body");
					await Bun.write(
						file,
						cause === "rewound witness" ? fixture.previous : cause === "occupied gap" ? "" : "Untrusted",
					);
					fs.chmodSync(file, 0o600);
				}
				const before = await fixture.snapshotBoth();
				const result = inspect();
				if (cause === "missing commit")
					expect(result).toEqual({ status: "uncommitted", transaction: fixture.transaction });
				else expect(result.status).toBe("unknown");
				expect(await fixture.snapshotBoth()).toEqual(before);
			} finally {
				close();
			}
		});
	}
});
