import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	initializeWitnessedArtifactIds,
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

function openPair(
	localRoot = temporaryRoot("artifact-id-witness-local-"),
	witnessRoot = temporaryRoot("artifact-id-witness-witness-"),
) {
	const previous = ManagedSessionStorageTestHooks.forcePathBacked;
	try {
		ManagedSessionStorageTestHooks.forcePathBacked = false;
		const local = new ManagedSessionDescendantStore(managedDirectoryRoot(localRoot), localRoot);
		stores.push(local);
		const witness = new ManagedSessionDescendantStore(managedDirectoryRoot(witnessRoot), witnessRoot);
		stores.push(witness);
		return { local, witness, localRoot, witnessRoot };
	} finally {
		if (previous === undefined) delete ManagedSessionStorageTestHooks.forcePathBacked;
		else ManagedSessionStorageTestHooks.forcePathBacked = previous;
	}
}

function runChild(script: string, env: Record<string, string>) {
	return Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
		cwd: path.join(import.meta.dir, "../src/session/internal"),
		env: { ...process.env, ...env },
		timeout: 8000,
	});
}

function nextIdOf(file: string): bigint {
	const bytes = fs.readFileSync(file);
	expect(bytes.length).toBe(44);
	return bytes.readBigUInt64BE(4);
}

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("witnessed artifact ID interruption", () => {
	it("refuses resume and preserves the mismatch after a crash following witness replacement", () => {
		const generation = crypto.randomUUID();
		const { local, witness, localRoot, witnessRoot } = openPair();
		initializeWitnessedArtifactIds(local, witness, generation);
		const localPath = path.join(localRoot, "next-id");
		const witnessPath = path.join(witnessRoot, "next-id");
		const localBefore = Buffer.from(fs.readFileSync(localPath));
		const witnessBefore = Buffer.from(fs.readFileSync(witnessPath));
		expect(localBefore.readBigUInt64BE(4)).toBe(0n);
		expect(witnessBefore.readBigUInt64BE(4)).toBe(0n);

		const child = runChild(
			`
			import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
			import { reserveWitnessedArtifactIds } from "./artifact-id-control";
			const local = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.LOCAL_ROOT), process.env.LOCAL_ROOT);
			const witness = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.WITNESS_ROOT), process.env.WITNESS_ROOT);
			const replace = witness.replaceExpected.bind(witness);
			witness.replaceExpected = (...args) => {
				replace(...args);
				process.kill(process.pid, "SIGKILL");
			};
			reserveWitnessedArtifactIds(local, witness, process.env.GENERATION, 7);
			`,
			{ LOCAL_ROOT: localRoot, WITNESS_ROOT: witnessRoot, GENERATION: generation },
		);
		expect(child.signalCode).toBe("SIGKILL");

		const localAfter = fs.readFileSync(localPath);
		const witnessAfter = fs.readFileSync(witnessPath);
		expect(localAfter).toEqual(localBefore);
		expect(witnessAfter).not.toEqual(witnessBefore);
		expect(witnessAfter.readBigUInt64BE(4)).toBe(7n);

		const resumed = openPair(localRoot, witnessRoot);
		const localSnapshot = Buffer.from(fs.readFileSync(localPath));
		const witnessSnapshot = Buffer.from(fs.readFileSync(witnessPath));
		expect(() => reserveWitnessedArtifactIds(resumed.local, resumed.witness, generation, 1)).toThrow(
			"artifact_id_witness_mismatch",
		);
		expect(fs.readFileSync(localPath)).toEqual(localSnapshot);
		expect(fs.readFileSync(witnessPath)).toEqual(witnessSnapshot);
		expect(() => initializeWitnessedArtifactIds(resumed.local, resumed.witness, generation)).toThrow(
			"artifact_id_control_not_empty",
		);
		expect(fs.readFileSync(localPath)).toEqual(localSnapshot);
		expect(fs.readFileSync(witnessPath)).toEqual(witnessSnapshot);
	}, 15000);

	it("leaves the reserved range consumed after a crash following local replacement", () => {
		const generation = crypto.randomUUID();
		const { local, witness, localRoot, witnessRoot } = openPair();
		initializeWitnessedArtifactIds(local, witness, generation);
		const localPath = path.join(localRoot, "next-id");
		const witnessPath = path.join(witnessRoot, "next-id");

		const child = runChild(
			`
			import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
			import { reserveWitnessedArtifactIds } from "./artifact-id-control";
			const local = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.LOCAL_ROOT), process.env.LOCAL_ROOT);
			const witness = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.WITNESS_ROOT), process.env.WITNESS_ROOT);
			const replace = local.replaceExpected.bind(local);
			local.replaceExpected = (...args) => {
				replace(...args);
				process.kill(process.pid, "SIGKILL");
			};
			reserveWitnessedArtifactIds(local, witness, process.env.GENERATION, 7);
			`,
			{ LOCAL_ROOT: localRoot, WITNESS_ROOT: witnessRoot, GENERATION: generation },
		);
		expect(child.signalCode).toBe("SIGKILL");
		expect(nextIdOf(localPath)).toBe(7n);
		expect(nextIdOf(witnessPath)).toBe(7n);

		const resumed = openPair(localRoot, witnessRoot);
		expect(reserveWitnessedArtifactIds(resumed.local, resumed.witness, generation, 3)).toBe(7);
		expect(reserveWitnessedArtifactIds(resumed.local, resumed.witness, generation, 1)).toBe(10);
	}, 15000);

	it("issues from one contender without retrying the loser when two processes reach witness replacement together", async () => {
		const generation = crypto.randomUUID();
		const { local, witness, localRoot, witnessRoot } = openPair();
		initializeWitnessedArtifactIds(local, witness, generation);
		const barrierRoot = temporaryRoot("artifact-id-witness-barrier-");
		const launch = (index: number) =>
			Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					`
					import * as fs from "node:fs";
					import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
					import { reserveWitnessedArtifactIds } from "./artifact-id-control";
					const local = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.LOCAL_ROOT), process.env.LOCAL_ROOT);
					const witness = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.WITNESS_ROOT), process.env.WITNESS_ROOT);
					const barrierRoot = process.env.BARRIER_ROOT;
					const index = process.env.INDEX;
					let witnessCalls = 0;
					let localCalls = 0;
					const witnessReplace = witness.replaceExpected.bind(witness);
					const localReplace = local.replaceExpected.bind(local);
					witness.replaceExpected = (...args) => {
						witnessCalls += 1;
						fs.closeSync(fs.openSync(barrierRoot + "/ready-" + index, "wx", 0o600));
						const end = Date.now() + 5000;
						while (!fs.existsSync(barrierRoot + "/ready-" + (1 - Number(index)))) {
							if (Date.now() > end) throw new Error("peer not ready");
							Bun.sleepSync(5);
						}
						return witnessReplace(...args);
					};
					local.replaceExpected = (...args) => {
						localCalls += 1;
						return localReplace(...args);
					};
					try {
						const start = reserveWitnessedArtifactIds(local, witness, process.env.GENERATION, 3);
						process.stdout.write("issued:" + start + ":witness:" + witnessCalls + ":local:" + localCalls);
					} catch (error) {
						process.stdout.write("conflict:" + (error instanceof Error ? error.message : String(error)) + ":witness:" + witnessCalls + ":local:" + localCalls);
					} finally {
						local.close();
						witness.close();
					}
					`,
				],
				{
					cwd: path.join(import.meta.dir, "../src/session/internal"),
					env: {
						...process.env,
						LOCAL_ROOT: localRoot,
						WITNESS_ROOT: witnessRoot,
						BARRIER_ROOT: barrierRoot,
						GENERATION: generation,
						INDEX: String(index),
					},
					stdout: "pipe",
					stderr: "pipe",
					timeout: 10000,
				},
			);
		const children = [launch(0), launch(1)];
		try {
			const results = await Promise.all(
				children.map(async child => {
					const [code, out, err] = await Promise.all([
						child.exited,
						new Response(child.stdout).text(),
						new Response(child.stderr).text(),
					]);
					if (code !== 0) throw new Error(`child exit ${code}: ${err}`);
					return out;
				}),
			);
			const [loser, winner] = results.sort();
			expect(winner).toBe("issued:0:witness:1:local:1");
			// The predecessor lock can time out before identity verification.
			expect(loser).toMatch(/^conflict:(managed_replace_identity_mismatch|transcript_busy):witness:1:local:0$/);
			const resumed = openPair(localRoot, witnessRoot);
			expect(reserveWitnessedArtifactIds(resumed.local, resumed.witness, generation, 1)).toBe(3);
			expect(reserveWitnessedArtifactIds(resumed.local, resumed.witness, generation, 1)).toBe(4);
		} finally {
			await Promise.all(children.map(child => child.exited));
		}
	}, 20000);
});
