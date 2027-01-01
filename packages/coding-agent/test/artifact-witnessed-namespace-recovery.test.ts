import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { ArtifactManager } from "../src/session/artifacts";
import {
	authorizeWitnessedArtifactNamespace,
	createWitnessedArtifactNamespace,
	openArtifactNamespace,
	verifyReadOnlyArtifactNamespace,
} from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

function openStore(directory?: string): ManagedSessionDescendantStore {
	if (!directory) {
		directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-witnessed-recovery-"));
		roots.push(directory);
	}
	const store = new ManagedSessionDescendantStore(managedDirectoryRoot(directory), directory);
	stores.push(store);
	return store;
}

async function fileState(file: string) {
	const { ino, size, mtimeNs, ctimeNs } = fs.statSync(file, { bigint: true });
	return { bytes: await Bun.file(file).bytes(), ino, size, mtimeNs, ctimeNs };
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("witnessed artifact namespace recovery", () => {
	it("rejects overlapping owners before publishing either issuance fence", async () => {
		const parent = openStore();
		const nested = openStore(parent.ensureDirectory("witness").canonicalPath);
		for (const [a, b] of [
			[parent, parent],
			[parent, openStore(parent.dir)],
			[parent, nested],
			[nested, parent],
		] as const) {
			await expect(createWitnessedArtifactNamespace(a, b)).rejects.toThrow("artifact_id_witness_overlap");
		}
		expect(fs.readdirSync(parent.dir)).toEqual(["witness"]);
		expect(fs.readdirSync(nested.dir)).toEqual([]);
	});

	it.serial("preserves both fences after interruption between witness and local initialization", async () => {
		const parent = openStore();
		const witness = openStore();
		const issuanceFile = path.join(parent.dir, "artifact-generation");
		const witnessFile = path.join(witness.dir, "next-id");
		const publish = witness.publishNoReplaceSync.bind(witness);
		const call = vi.spyOn(witness, "publishNoReplaceSync").mockImplementation((name, bytes, mode) => {
			publish(name, bytes, mode);
			throw new Error("injected_after_witness_next_id");
		});
		await expect(createWitnessedArtifactNamespace(parent, witness)).rejects.toThrow("injected_after_witness_next_id");
		const entries = fs.readdirSync(parent.dir).sort();
		expect(entries).not.toContain("artifacts-v2");
		const pending = entries.filter(name => name.startsWith(".issuing-artifacts-"));
		expect(pending).toHaveLength(1);
		expect(fs.existsSync(path.join(parent.dir, pending[0]!, "control", "next-id"))).toBe(false);
		const proof = await fileState(witnessFile);
		const fence = await fileState(issuanceFile);
		expect(Buffer.from(proof.bytes).toString("ascii", 0, 4)).toBe("AIW3");
		expect(Buffer.from(proof.bytes).readBigUInt64BE(4)).toBe(0n);
		expect(Buffer.from(fence.bytes).toString()).toMatch(/^W3:[a-f0-9-]{36}$/);
		await expect(createWitnessedArtifactNamespace(parent, witness)).rejects.toThrow("destination_conflict");
		expect(call).toHaveBeenCalledTimes(1);
		expect(await fileState(witnessFile)).toEqual(proof);
		expect(await fileState(issuanceFile)).toEqual(fence);
		expect(fs.readdirSync(parent.dir).sort()).toEqual(entries);
	});

	for (const restored of ["control", "witness"] as const) {
		it.serial(`refuses reads, reservations and resume before recovery after restoring only ${restored}`, async () => {
			const parent = openStore();
			const witness = openStore();
			const binding = await createWitnessedArtifactNamespace(parent, witness);
			const local = path.join(binding.control.canonicalPath, "next-id");
			const proof = path.join(witness.dir, "next-id");
			const file = restored === "control" ? local : proof;
			const handle = openArtifactNamespace(parent, binding);
			const manager = ArtifactManager.openNamespaceManager(parent, binding);
			try {
				expect(handle.reserve(2)).toBe(0);
				const previous = await Bun.file(file).bytes();
				expect(await manager.save("kept", "bash")).toBe("2");
				const resumedParent = openStore(parent.dir);
				const resumedWitness = openStore(witness.dir);
				await Bun.write(file, previous);
				const payload = binding.payload.canonicalPath;
				const snapshot = async () => ({
					local: await fileState(local),
					proof: await fileState(proof),
					names: fs.readdirSync(payload).sort(),
					body: await fileState(path.join(payload, "2.bash.log")),
				});
				const before = await snapshot();
				expect(Buffer.from(before.local.bytes).readBigUInt64BE(4)).toBe(restored === "control" ? 2n : 3n);
				expect(Buffer.from(before.proof.bytes).readBigUInt64BE(4)).toBe(restored === "witness" ? 2n : 3n);
				const openRecovery = vi.spyOn(native, "openRecoveryFsRootExpected");
				const mismatch = "artifact_id_witness_mismatch";
				expect(() => handle.reserve(1)).toThrow(mismatch);
				expect(() => manager.allocateId()).toThrow(mismatch);
				await expect(manager.save("blocked", "bash")).rejects.toThrow(mismatch);
				expect(() => verifyReadOnlyArtifactNamespace(parent, structuredClone(binding))).toThrow(mismatch);
				expect(() =>
					authorizeWitnessedArtifactNamespace(resumedParent, structuredClone(binding), resumedWitness),
				).toThrow(mismatch);
				expect(openRecovery).not.toHaveBeenCalled();
				expect(await snapshot()).toEqual(before);
			} finally {
				manager.close();
				handle.close();
			}
		});
	}
});
