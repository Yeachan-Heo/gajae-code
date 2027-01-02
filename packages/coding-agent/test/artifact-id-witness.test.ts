import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	initializeArtifactIdControl,
	initializeWitnessedArtifactIds,
	inspectArtifactIdControl,
	reserveArtifactIds,
	reserveWitnessedArtifactIds,
} from "../src/session/internal/artifact-id-control";
import {
	ManagedSessionDescendantStore,
	ManagedSessionStorageTestHooks,
	managedDirectoryRoot,
} from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

function temporaryRoot(prefix: string): string {
	const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	roots.push(directory);
	return directory;
}

function openStore(root: string): ManagedSessionDescendantStore {
	const previous = ManagedSessionStorageTestHooks.forcePathBacked;
	try {
		ManagedSessionStorageTestHooks.forcePathBacked = false;
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
		stores.push(store);
		return store;
	} finally {
		if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
		else ManagedSessionStorageTestHooks.forcePathBacked = previous;
	}
}

function openPair(
	localRoot = temporaryRoot("artifact-id-witness-local-"),
	witnessRoot = temporaryRoot("artifact-id-witness-witness-"),
): {
	local: ManagedSessionDescendantStore;
	witness: ManagedSessionDescendantStore;
	localRoot: string;
	witnessRoot: string;
} {
	return {
		local: openStore(localRoot),
		witness: openStore(witnessRoot),
		localRoot,
		witnessRoot,
	};
}

function nextIdOf(file: string): bigint {
	const bytes = fs.readFileSync(file);
	expect(bytes.length).toBe(44);
	return bytes.readBigUInt64BE(4);
}

function fileState(file: string) {
	const stat = fs.statSync(file, { bigint: true });
	return {
		bytes: fs.readFileSync(file),
		ino: stat.ino,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
	};
}

function expectUnchanged(
	file: string,
	before: { bytes: Buffer<ArrayBuffer>; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
): void {
	expect(fileState(file)).toEqual(before);
}

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("witnessed artifact ID control", () => {
	it("starts both controls at zero and resumes sequential reservations after reopen", () => {
		const generation = crypto.randomUUID();
		const { local, witness, localRoot, witnessRoot } = openPair();
		initializeWitnessedArtifactIds(local, witness, generation);
		const localFile = path.join(localRoot, "next-id");
		const witnessFile = path.join(witnessRoot, "next-id");
		expect(fs.readFileSync(localFile).subarray(0, 4).toString()).toBe("AID3");
		expect(fs.readFileSync(witnessFile).subarray(0, 4).toString()).toBe("AIW3");
		expect(nextIdOf(localFile)).toBe(0n);
		expect(nextIdOf(witnessFile)).toBe(0n);

		expect(reserveWitnessedArtifactIds(local, witness, generation, 3)).toBe(0);
		expect(nextIdOf(localFile)).toBe(3n);
		expect(nextIdOf(witnessFile)).toBe(3n);
		expect(reserveWitnessedArtifactIds(local, witness, generation, 2)).toBe(3);
		expect(nextIdOf(localFile)).toBe(5n);
		expect(nextIdOf(witnessFile)).toBe(5n);

		const reopened = openPair(localRoot, witnessRoot);
		expect(reserveWitnessedArtifactIds(reopened.local, reopened.witness, generation, 4)).toBe(5);
		expect(nextIdOf(localFile)).toBe(9n);
		expect(nextIdOf(witnessFile)).toBe(9n);
		expect(() => initializeWitnessedArtifactIds(reopened.local, reopened.witness, generation)).toThrow(
			"artifact_id_control_not_empty",
		);
		expect(nextIdOf(localFile)).toBe(9n);
		expect(nextIdOf(witnessFile)).toBe(9n);
	});

	it("does not retry the local CAS against a byte-identical successor after witness advancement", () => {
		const generation = crypto.randomUUID();
		const { local, witness, localRoot, witnessRoot } = openPair();
		initializeWitnessedArtifactIds(local, witness, generation);
		const file = path.join(localRoot, "next-id");
		const original = fileState(file);
		const publish = witness.replaceExpected.bind(witness);
		const exchange = vi.spyOn(witness, "replaceExpected").mockImplementationOnce((...args) => {
			publish(...args);
			fs.writeFileSync(`${file}.other`, original.bytes, { mode: 0o600, flag: "wx" });
			fs.renameSync(`${file}.other`, file);
		});
		try {
			expect(() => reserveWitnessedArtifactIds(local, witness, generation, 4)).toThrow(
				"managed_replace_identity_mismatch",
			);
			expect(exchange).toHaveBeenCalledTimes(1);
		} finally {
			exchange.mockRestore();
		}
		const successor = fileState(file);
		expect(successor.ino).not.toBe(original.ino);
		expect(successor.bytes).toEqual(original.bytes);
		expect(nextIdOf(path.join(witnessRoot, "next-id"))).toBe(4n);
		const reopened = openPair(localRoot, witnessRoot);
		expect(() => reserveWitnessedArtifactIds(reopened.local, reopened.witness, generation, 1)).toThrow(
			"artifact_id_witness_mismatch",
		);
		expectUnchanged(file, successor);
	});

	for (const restored of ["local", "witness"] as const) {
		it(`refuses resume without rewriting either side after restoring only the ${restored} control`, () => {
			const generation = crypto.randomUUID();
			const { local, witness, localRoot, witnessRoot } = openPair();
			initializeWitnessedArtifactIds(local, witness, generation);
			const localFile = path.join(localRoot, "next-id");
			const witnessFile = path.join(witnessRoot, "next-id");
			expect(reserveWitnessedArtifactIds(local, witness, generation, 3)).toBe(0);
			const localAtThree = fs.readFileSync(localFile);
			const witnessAtThree = fs.readFileSync(witnessFile);
			expect(reserveWitnessedArtifactIds(local, witness, generation, 2)).toBe(3);
			expect(nextIdOf(localFile)).toBe(5n);
			expect(nextIdOf(witnessFile)).toBe(5n);

			fs.writeFileSync(
				restored === "local" ? localFile : witnessFile,
				restored === "local" ? localAtThree : witnessAtThree,
			);
			expect(nextIdOf(restored === "local" ? localFile : witnessFile)).toBe(3n);
			const beforeLocal = fileState(localFile);
			const beforeWitness = fileState(witnessFile);

			const reopened = openPair(localRoot, witnessRoot);
			expect(() => reserveWitnessedArtifactIds(reopened.local, reopened.witness, generation, 1)).toThrow(
				"artifact_id_witness_mismatch",
			);
			expectUnchanged(localFile, beforeLocal);
			expectUnchanged(witnessFile, beforeWitness);
			expect(() => initializeWitnessedArtifactIds(reopened.local, reopened.witness, generation)).toThrow(
				"artifact_id_control_not_empty",
			);
			expectUnchanged(localFile, beforeLocal);
			expectUnchanged(witnessFile, beforeWitness);
		});
	}

	for (const missing of ["local", "witness"] as const) {
		it(`refuses reservation without recreating the missing ${missing} control`, () => {
			const generation = crypto.randomUUID();
			const { local, witness, localRoot, witnessRoot } = openPair();
			initializeWitnessedArtifactIds(local, witness, generation);
			const localFile = path.join(localRoot, "next-id");
			const witnessFile = path.join(witnessRoot, "next-id");
			expect(reserveWitnessedArtifactIds(local, witness, generation, 2)).toBe(0);

			const removed = missing === "local" ? localFile : witnessFile;
			const retained = missing === "local" ? witnessFile : localFile;
			fs.unlinkSync(removed);
			const beforeRetained = fileState(retained);

			expect(() => reserveWitnessedArtifactIds(local, witness, generation, 1)).toThrow(
				"artifact_id_control_missing",
			);
			expect(fs.existsSync(removed)).toBe(false);
			expectUnchanged(retained, beforeRetained);
			expect(() => initializeWitnessedArtifactIds(local, witness, generation)).toThrow(
				"artifact_id_control_not_empty",
			);
			expect(fs.existsSync(removed)).toBe(false);
			expectUnchanged(retained, beforeRetained);
		});
	}

	it("rejects malformed and different generations without writing", () => {
		const generation = crypto.randomUUID();
		const otherGeneration = crypto.randomUUID();
		const { local, witness, localRoot, witnessRoot } = openPair();
		const localFile = path.join(localRoot, "next-id");
		const witnessFile = path.join(witnessRoot, "next-id");

		for (const invalid of ["", "not-a-uuid", "00000000-0000-4000-8000-00000000000G"]) {
			expect(() => initializeWitnessedArtifactIds(local, witness, invalid)).toThrow(
				"invalid_artifact_id_generation",
			);
			expect(fs.readdirSync(localRoot)).toEqual([]);
			expect(fs.readdirSync(witnessRoot)).toEqual([]);
		}

		initializeWitnessedArtifactIds(local, witness, generation);
		expect(reserveWitnessedArtifactIds(local, witness, generation, 2)).toBe(0);
		const beforeLocal = fileState(localFile);
		const beforeWitness = fileState(witnessFile);

		expect(() => reserveWitnessedArtifactIds(local, witness, "", 1)).toThrow("invalid_artifact_id_generation");
		expectUnchanged(localFile, beforeLocal);
		expectUnchanged(witnessFile, beforeWitness);
		expect(() => reserveWitnessedArtifactIds(local, witness, otherGeneration, 1)).toThrow(
			"artifact_id_control_corrupt",
		);
		expectUnchanged(localFile, beforeLocal);
		expectUnchanged(witnessFile, beforeWitness);
	});

	it("refuses the legacy single-counter API on witness-format controls", () => {
		const generation = crypto.randomUUID();
		const { local, witness, localRoot, witnessRoot } = openPair();
		initializeWitnessedArtifactIds(local, witness, generation);
		expect(reserveWitnessedArtifactIds(local, witness, generation, 2)).toBe(0);
		const localFile = path.join(localRoot, "next-id");
		const witnessFile = path.join(witnessRoot, "next-id");
		const beforeLocal = fileState(localFile);
		const beforeWitness = fileState(witnessFile);

		for (const store of [local, witness]) {
			expect(() => inspectArtifactIdControl(store)).toThrow("artifact_id_control_corrupt");
			expect(() => inspectArtifactIdControl(store, generation)).toThrow("artifact_id_control_corrupt");
			expect(() => reserveArtifactIds(store, 1)).toThrow("artifact_id_control_corrupt");
			expect(() => reserveArtifactIds(store, 1, generation)).toThrow("artifact_id_control_corrupt");
			expect(() => initializeArtifactIdControl(store, 0n)).toThrow("artifact_id_control_not_empty");
			expect(() => initializeArtifactIdControl(store, 0n, generation)).toThrow("artifact_id_control_not_empty");
		}
		expectUnchanged(localFile, beforeLocal);
		expectUnchanged(witnessFile, beforeWitness);
	});

	it("rejects the same store or directory in both roles", () => {
		const generation = crypto.randomUUID();
		const root = temporaryRoot("artifact-id-witness-same-");
		const store = openStore(root);
		const alias = openStore(root);
		expect(() => initializeWitnessedArtifactIds(store, store, generation)).toThrow("artifact_id_witness_overlap");
		expect(() => initializeWitnessedArtifactIds(store, alias, generation)).toThrow("artifact_id_witness_overlap");
		expect(fs.readdirSync(root)).toEqual([]);

		const pair = openPair();
		initializeWitnessedArtifactIds(pair.local, pair.witness, generation);
		expect(reserveWitnessedArtifactIds(pair.local, pair.witness, generation, 2)).toBe(0);
		const localFile = path.join(pair.localRoot, "next-id");
		const witnessFile = path.join(pair.witnessRoot, "next-id");
		const localAlias = openStore(pair.localRoot);
		const beforeLocal = fileState(localFile);
		const beforeWitness = fileState(witnessFile);
		expect(() => reserveWitnessedArtifactIds(pair.local, pair.local, generation, 1)).toThrow(
			"artifact_id_witness_overlap",
		);
		expect(() => reserveWitnessedArtifactIds(pair.local, localAlias, generation, 1)).toThrow(
			"artifact_id_witness_overlap",
		);
		expectUnchanged(localFile, beforeLocal);
		expectUnchanged(witnessFile, beforeWitness);
	});

	it("rejects nested local and witness roots in either direction", () => {
		const generation = crypto.randomUUID();
		for (const nesting of ["witness-inside-local", "local-inside-witness"] as const) {
			const outer = temporaryRoot("artifact-id-witness-outer-");
			const inner = path.join(outer, "inner");
			fs.mkdirSync(inner, { mode: 0o700 });
			fs.chmodSync(inner, 0o700);
			const pair = nesting === "witness-inside-local" ? openPair(outer, inner) : openPair(inner, outer);
			expect(() => initializeWitnessedArtifactIds(pair.local, pair.witness, generation)).toThrow(
				"artifact_id_witness_overlap",
			);
			expect(fs.readdirSync(outer).sort()).toEqual(["inner"]);
			expect(fs.readdirSync(inner)).toEqual([]);
		}
	});

	for (const replaced of ["local", "witness"] as const) {
		it(`refuses resume with a new handle after replacing the ${replaced} directory inode`, () => {
			const generation = crypto.randomUUID();
			const pair = openPair();
			initializeWitnessedArtifactIds(pair.local, pair.witness, generation);
			expect(reserveWitnessedArtifactIds(pair.local, pair.witness, generation, 3)).toBe(0);
			const localFile = path.join(pair.localRoot, "next-id");
			const witnessFile = path.join(pair.witnessRoot, "next-id");
			const root = replaced === "local" ? pair.localRoot : pair.witnessRoot;
			const file = path.join(root, "next-id");
			const oldBytes = fs.readFileSync(file);
			const oldMode = fs.statSync(file).mode & 0o777;
			const oldInode = fs.statSync(root, { bigint: true }).ino;

			const displaced = `${root}-displaced`;
			roots.push(displaced);
			fs.renameSync(root, displaced);
			fs.mkdirSync(root, { mode: 0o700 });
			fs.chmodSync(root, 0o700);
			fs.writeFileSync(file, oldBytes, { mode: oldMode });
			fs.chmodSync(file, oldMode);
			expect(fs.statSync(root, { bigint: true }).ino).not.toBe(oldInode);
			const beforeLocal = fileState(localFile);
			const beforeWitness = fileState(witnessFile);

			const reopened = openPair(pair.localRoot, pair.witnessRoot);
			expect(() => reserveWitnessedArtifactIds(reopened.local, reopened.witness, generation, 1)).toThrow(
				"artifact_id_control_corrupt",
			);
			expectUnchanged(localFile, beforeLocal);
			expectUnchanged(witnessFile, beforeWitness);
		});
	}

	it("reports exhaustion through reserve without advancing or overwriting either control", () => {
		const generation = crypto.randomUUID();
		const { local, witness, localRoot, witnessRoot } = openPair();
		initializeWitnessedArtifactIds(local, witness, generation);
		const localFile = path.join(localRoot, "next-id");
		const witnessFile = path.join(witnessRoot, "next-id");

		expect(reserveWitnessedArtifactIds(local, witness, generation, Number.MAX_SAFE_INTEGER)).toBe(0);
		expect(nextIdOf(localFile)).toBe(BigInt(Number.MAX_SAFE_INTEGER));
		expect(nextIdOf(witnessFile)).toBe(BigInt(Number.MAX_SAFE_INTEGER));
		let beforeLocal = fileState(localFile);
		let beforeWitness = fileState(witnessFile);
		expect(() => reserveWitnessedArtifactIds(local, witness, generation, 2)).toThrow("artifact_id_exhausted");
		expectUnchanged(localFile, beforeLocal);
		expectUnchanged(witnessFile, beforeWitness);

		expect(reserveWitnessedArtifactIds(local, witness, generation, 1)).toBe(Number.MAX_SAFE_INTEGER);
		expect(nextIdOf(localFile)).toBe(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
		expect(nextIdOf(witnessFile)).toBe(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
		beforeLocal = fileState(localFile);
		beforeWitness = fileState(witnessFile);
		expect(() => reserveWitnessedArtifactIds(local, witness, generation, 1)).toThrow("artifact_id_exhausted");
		expectUnchanged(localFile, beforeLocal);
		expectUnchanged(witnessFile, beforeWitness);

		const reopened = openPair(localRoot, witnessRoot);
		expect(() => reserveWitnessedArtifactIds(reopened.local, reopened.witness, generation, 1)).toThrow(
			"artifact_id_exhausted",
		);
		expectUnchanged(localFile, beforeLocal);
		expectUnchanged(witnessFile, beforeWitness);
	});

	it("ignores path-backed cleanup only for witnessed pair reservation exchanges", async () => {
		const generation = crypto.randomUUID();
		const pair = openPair();
		initializeWitnessedArtifactIds(pair.local, pair.witness, generation);
		pair.local.close();
		pair.witness.close();
		const evidence = [];
		for (const dir of [pair.localRoot, pair.witnessRoot]) {
			const file = path.join(dir, ".gjc-replace-cleanup-unrelated");
			await Bun.write(file, "peer", { mode: 0o600 });
			evidence.push({ file, before: fileState(file) });
		}

		const reopened = openPair(pair.localRoot, pair.witnessRoot);
		expect(reserveWitnessedArtifactIds(reopened.local, reopened.witness, generation, 2)).toBe(0);
		const localFile = path.join(pair.localRoot, "next-id");
		const witnessFile = path.join(pair.witnessRoot, "next-id");
		expect(nextIdOf(localFile)).toBe(2n);
		expect(nextIdOf(witnessFile)).toBe(2n);
		expect(reserveWitnessedArtifactIds(reopened.local, reopened.witness, generation, 3)).toBe(2);
		expect(nextIdOf(localFile)).toBe(5n);
		expect(nextIdOf(witnessFile)).toBe(5n);
		for (const { file, before } of evidence) expectUnchanged(file, before);

		const current = reopened.local.readExpectedBounded("next-id", 128);
		if (!current) throw new Error("Missing witnessed control");
		expect(() => reopened.local.replaceExpected("next-id", current.bytes, current, "artifact-id-control")).toThrow(
			"managed_replace_cleanup_receipt_invalid",
		);
		expect(nextIdOf(localFile)).toBe(5n);
		expect(nextIdOf(witnessFile)).toBe(5n);
	});
});
