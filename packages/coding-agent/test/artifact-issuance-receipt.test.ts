import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	issueArtifactSession,
	readArtifactSessionReceipt,
	resumeArtifactSession,
} from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const SESSION = "issuance_receipt-01";

function openStore(): ManagedSessionDescendantStore {
	const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-issuance-"));
	roots.push(directory);
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(directory), directory);
	stores.push(store);
	return store;
}

async function fileState(file: string) {
	const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	if (!stat) return null;
	return {
		ino: stat.ino,
		nlink: stat.nlink,
		mode: stat.mode & 0o777n,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		bytes: Buffer.from(await Bun.file(file).bytes()),
	};
}

async function evidence(parentRoot: string, witnessRoot: string) {
	return {
		parentEntries: fs.readdirSync(parentRoot).sort(),
		witnessEntries: fs.readdirSync(witnessRoot).sort(),
		parentNext: await fileState(path.join(parentRoot, "artifacts-v2", "control", "next-id")),
		witnessNext: await fileState(path.join(witnessRoot, "next-id")),
		receipt: await fileState(path.join(witnessRoot, "artifact-issuance")),
	};
}

async function rejectsRead(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	sessionId: string,
): Promise<void> {
	const before = await evidence(parent.dir, witness.dir);
	expect(() => readArtifactSessionReceipt(parent, witness, sessionId)).toThrow("artifact_issuance_invalid");
	expect(() => resumeArtifactSession(parent, witness, sessionId)).toThrow("artifact_issuance_invalid");
	expect(await evidence(parent.dir, witness.dir)).toEqual(before);
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("artifact issuance receipt", () => {
	it("rejects invalid session ids and nonempty roots before issuance without changing either side", async () => {
		const parent = openStore();
		const witness = openStore();
		const empty = await evidence(parent.dir, witness.dir);
		for (const sessionId of ["", "bad.id", "a".repeat(129), "세션"]) {
			await expect(issueArtifactSession(parent, witness, sessionId)).rejects.toThrow("invalid_artifact_session_id");
			expect(await evidence(parent.dir, witness.dir)).toEqual(empty);
		}
		for (const occupied of ["parent", "witness"] as const) {
			const local = openStore();
			const proof = openStore();
			const target = occupied === "parent" ? local : proof;
			const claim = path.join(target.dir, "claim");
			await Bun.write(claim, "existing claim");
			fs.chmodSync(claim, 0o600);
			const claimBefore = await fileState(claim);
			const before = await evidence(local.dir, proof.dir);
			await expect(issueArtifactSession(local, proof, "valid-session")).rejects.toThrow(
				"artifact_id_control_not_empty",
			);
			expect(await evidence(local.dir, proof.dir)).toEqual(before);
			expect(await fileState(claim)).toEqual(claimBefore);
		}
	});

	it("refuses receipts with another session, parent, witness, or copied into another witness", async () => {
		const parentA = openStore();
		const witnessA = openStore();
		const parentB = openStore();
		const witnessB = openStore();
		await issueArtifactSession(parentA, witnessA, SESSION);
		await issueArtifactSession(parentB, witnessB, SESSION);
		const bytes = Buffer.from(await Bun.file(path.join(witnessA.dir, "artifact-issuance")).bytes());
		expect(bytes.length).toBe(120);
		await rejectsRead(parentA, witnessA, "other-session");
		await rejectsRead(parentB, witnessA, SESSION);
		await rejectsRead(parentA, witnessB, SESSION);
		const copiedWitness = openStore();
		const copy = path.join(copiedWitness.dir, "artifact-issuance");
		await Bun.write(copy, bytes);
		fs.chmodSync(copy, 0o600);
		await rejectsRead(parentA, copiedWitness, SESSION);
	});

	it("rejects missing, damaged, oversized, insecure and hardlinked receipts without repair", async () => {
		const tamperings: ((receipt: string, witness: ManagedSessionDescendantStore) => Promise<void> | void)[] = [
			receipt => fs.unlinkSync(receipt),
			async receipt => {
				const bytes = Buffer.from(await Bun.file(receipt).bytes());
				bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 0xff, bytes.length - 1);
				await Bun.write(receipt, bytes);
			},
			async receipt => {
				const bytes = Buffer.from(await Bun.file(receipt).bytes());
				await Bun.write(receipt, Buffer.concat([bytes, Buffer.from([0])]));
			},
			receipt => fs.chmodSync(receipt, 0o644),
			(receipt, witness) => fs.linkSync(receipt, path.join(witness.dir, "receipt-link")),
		];
		for (const tamper of tamperings) {
			const parent = openStore();
			const witness = openStore();
			await issueArtifactSession(parent, witness, SESSION);
			const receipt = path.join(witness.dir, "artifact-issuance");
			await tamper(receipt, witness);
			const before = await evidence(parent.dir, witness.dir);
			expect(() => resumeArtifactSession(parent, witness, SESSION)).toThrow();
			expect(await evidence(parent.dir, witness.dir)).toEqual(before);
		}
	});

	it("rejects a byte-identical receipt inode swap during namespace validation", async () => {
		const parent = openStore();
		const witness = openStore();
		await issueArtifactSession(parent, witness, SESSION);
		const receipt = path.join(witness.dir, "artifact-issuance");
		const replacement = path.join(witness.dir, ".receipt-swap");
		await Bun.write(replacement, await Bun.file(receipt).bytes());
		fs.chmodSync(replacement, 0o600);
		const original = await evidence(parent.dir, witness.dir);
		const originalReceipt = original.receipt;
		if (!originalReceipt) throw new Error("receipt_not_issued");
		const read = witness.readRangeExpectedSync.bind(witness);
		let swapped = originalReceipt;
		const readSpy = vi
			.spyOn(witness, "readRangeExpectedSync")
			.mockImplementation((relativePath, start, length, expected) => {
				const snapshot = read(relativePath, start, length, expected);
				if (swapped === originalReceipt) {
					fs.renameSync(replacement, receipt);
					const stat = fs.lstatSync(receipt, { bigint: true });
					swapped = {
						ino: stat.ino,
						nlink: stat.nlink,
						mode: stat.mode & 0o777n,
						size: stat.size,
						mtimeNs: stat.mtimeNs,
						ctimeNs: stat.ctimeNs,
						bytes: originalReceipt.bytes,
					};
				}
				return snapshot;
			});
		expect(() => readArtifactSessionReceipt(parent, witness, SESSION)).toThrow("managed_range_generation_mismatch");
		expect(readSpy).toHaveBeenCalledTimes(2);
		const after = await evidence(parent.dir, witness.dir);
		expect(after).toEqual({
			...original,
			receipt: swapped,
			witnessEntries: original.witnessEntries.filter(name => name !== ".receipt-swap"),
		});
		expect(after.receipt?.ino).not.toBe(originalReceipt.ino);
	});
});
