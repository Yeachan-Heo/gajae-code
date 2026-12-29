import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "../src/session/artifacts";
import { readCommittedArtifactAsync } from "../src/session/internal/artifact-group-reader";
import {
	createArtifactAttemptTicket,
	inspectJournaledArtifactGroup,
	publishArtifactGroup,
	publishJournaledArtifactGroup,
} from "../src/session/internal/artifact-group-store";
import {
	type ArtifactNamespaceBinding,
	authorizeWitnessedArtifactNamespace,
	createArtifactNamespace,
	createWitnessedArtifactNamespace,
	openArtifactNamespace,
	verifyReadOnlyArtifactNamespace,
} from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

function openStore(dir?: string): ManagedSessionDescendantStore {
	if (!dir) {
		dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-witnessed-"));
		roots.push(dir);
	}
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	stores.push(store);
	return store;
}

function reserve(parent: ManagedSessionDescendantStore, binding: ArtifactNamespaceBinding, count = 1): number {
	const handle = openArtifactNamespace(parent, binding);
	try {
		return handle.reserve(count);
	} finally {
		handle.close();
	}
}

async function counter(dir: string) {
	const file = path.join(dir, "next-id");
	const { ino, size, mtimeNs, ctimeNs } = fs.statSync(file, { bigint: true });
	const bytes = Buffer.from(await Bun.file(file).bytes());
	return { ino, size, mtimeNs, ctimeNs, bytes, magic: bytes.toString("ascii", 0, 4), next: bytes.readBigUInt64BE(4) };
}

afterEach(() => {
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("witnessed artifact namespace", () => {
	it("shares reservations across the manager, groups, journal and resumed issuer; worker reads consume none", async () => {
		const parent = openStore();
		const witness = openStore();
		const binding = await createWitnessedArtifactNamespace(parent, witness);
		expect(binding.witness).toEqual(witness.subtreeRootAuthority);
		const check = async (next: bigint) => {
			expect(await counter(binding.control.canonicalPath)).toMatchObject({ magic: "AID3", next });
			expect(await counter(witness.dir)).toMatchObject({ magic: "AIW3", next });
		};
		await check(0n);
		expect(reserve(parent, binding)).toBe(0);
		const manager = ArtifactManager.openNamespaceManager(parent, binding);
		try {
			expect(await manager.save("manager payload", "bash")).toBe("1");
			expect(await manager.readRange("1")).toBe("manager payload");
		} finally {
			manager.close();
		}
		await check(2n);
		const left = { tool: "bash", bytes: Buffer.from("left") };
		const right = { tool: "ssh", bytes: Buffer.from("right") };
		expect(publishArtifactGroup(parent, binding, [left, null, right])).toMatchObject({ start: 2, count: 3 });
		const signal = AbortSignal.timeout(5000);
		const read = (id: number) => readCommittedArtifactAsync(parent, binding, id, signal);
		expect((await read(2))?.bytes).toEqual(new Uint8Array(left.bytes));
		expect(await read(3)).toBeNull();
		const remote = await read(4);
		expect(remote?.bytes).toEqual(new Uint8Array(right.bytes));
		expect(remote?.item).toMatchObject({ id: 4, tool: "ssh", untrusted: true });
		await check(5n);
		const ticket = createArtifactAttemptTicket(binding, [left]);
		expect(publishJournaledArtifactGroup(parent, binding, ticket, [left]).start).toBe(5);
		expect(inspectJournaledArtifactGroup(parent, binding, ticket).status).toBe("committed");
		parent.close();
		witness.close();
		const resumed = openStore(parent.dir);
		const receipt = structuredClone(binding);
		const authorized = authorizeWitnessedArtifactNamespace(resumed, receipt, openStore(witness.dir));
		expect(() => reserve(resumed, receipt)).toThrow("artifact_namespace_witness_required");
		Object.assign(receipt.control, { canonicalPath: witness.dir });
		expect(reserve(resumed, authorized, 2)).toBe(6);
		await check(8n);
	}, 15000);

	it("rejects wrong witnesses, stripped receipts and closed capabilities without changing either file", async () => {
		const parent = openStore();
		const witness = openStore();
		const other = openStore();
		const binding = await createWitnessedArtifactNamespace(parent, witness);
		const handle = openArtifactNamespace(parent, binding);
		try {
			expect(handle.reserve(2)).toBe(0);
			const before = await counter(binding.control.canonicalPath);
			const proof = await counter(witness.dir);
			const clone = structuredClone(binding);
			const { witness: omitted, ...stripped } = clone;
			expect(omitted).toEqual(witness.subtreeRootAuthority);
			expect(() => authorizeWitnessedArtifactNamespace(parent, clone, other)).toThrow("artifact_namespace_mismatch");
			const swapped = { ...clone, witness: other.subtreeRootAuthority };
			expect(() => authorizeWitnessedArtifactNamespace(parent, swapped, other)).toThrow(
				"artifact_id_control_corrupt",
			);
			expect(() => verifyReadOnlyArtifactNamespace(parent, stripped)).toThrow("artifact_namespace_mismatch");
			expect(() => reserve(parent, stripped)).toThrow("artifact_namespace_mismatch");
			expect(() => ArtifactManager.openNamespaceManager(parent, clone)).toThrow(
				"artifact_namespace_witness_required",
			);
			expect(() => reserve(parent, clone)).toThrow("artifact_namespace_witness_required");
			witness.close();
			expect(() => handle.reserve(1)).toThrow();
			expect(() => authorizeWitnessedArtifactNamespace(parent, clone, witness)).toThrow();
			expect(await counter(binding.control.canonicalPath)).toEqual(before);
			expect(await counter(witness.dir)).toEqual(proof);
			expect(fs.readdirSync(other.dir)).toEqual([]);
		} finally {
			handle.close();
		}
	});

	it("refuses to convert an existing AID2 namespace by supplying a witness", async () => {
		const parent = openStore();
		const witness = openStore();
		const normal = await createArtifactNamespace(parent);
		const forged = { ...normal, witness: witness.subtreeRootAuthority };
		const before = await counter(normal.control.canonicalPath);
		expect(() => authorizeWitnessedArtifactNamespace(parent, forged, witness)).toThrow("artifact_namespace_mismatch");
		expect(() => reserve(parent, forged)).toThrow("artifact_namespace_mismatch");
		expect(await counter(normal.control.canonicalPath)).toEqual(before);
		expect(fs.readdirSync(witness.dir)).toEqual([]);
		expect(reserve(parent, normal)).toBe(0);
	});

	for (const target of ["control", "witness"] as const) {
		it(`keeps an unrelated replacement receipt beside the witnessed ${target} counter intact across reservations`, async () => {
			const parent = openStore();
			const witness = openStore();
			const binding = await createWitnessedArtifactNamespace(parent, witness);
			const directory = target === "control" ? binding.control.canonicalPath : witness.dir;
			const receipt = path.join(directory, ".gjc-replace-cleanup-unrelated");
			await Bun.write(receipt, "peer", { mode: 0o600 });
			const receiptState = async () => {
				const stat = fs.statSync(receipt, { bigint: true });
				return {
					ino: stat.ino,
					size: stat.size,
					ctimeNs: stat.ctimeNs,
					bytes: Buffer.from(await Bun.file(receipt).bytes()),
				};
			};
			const before = await receiptState();
			const expectReceiptIntact = async () => {
				expect(await receiptState()).toEqual(before);
			};
			const checkNext = async (next: bigint) => {
				expect(await counter(binding.control.canonicalPath)).toMatchObject({ magic: "AID3", next });
				expect(await counter(witness.dir)).toMatchObject({ magic: "AIW3", next });
			};
			await checkNext(0n);
			expect(reserve(parent, binding)).toBe(0);
			await checkNext(1n);
			await expectReceiptIntact();
			expect(reserve(parent, binding, 2)).toBe(1);
			await checkNext(3n);
			await expectReceiptIntact();
			parent.close();
			witness.close();
			const resumed = openStore(parent.dir);
			const authorized = authorizeWitnessedArtifactNamespace(
				resumed,
				structuredClone(binding),
				openStore(witness.dir),
			);
			expect(reserve(resumed, authorized)).toBe(3);
			await checkNext(4n);
			await expectReceiptIntact();
		});
	}
});
