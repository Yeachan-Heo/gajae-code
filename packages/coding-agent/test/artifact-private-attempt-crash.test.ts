import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ArtifactGroupIdentity } from "../src/session/internal/artifact-group-record";
import {
	type ArtifactGroupBody,
	inspectPrivateArtifactAttempt,
	publishPrivateArtifactAttempt,
} from "../src/session/internal/artifact-group-store";
import { issueArtifactSession } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

type CrashStage = "ticket" | "before-journal" | "journal" | "commit";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLOTS: readonly (ArtifactGroupBody | null)[] = [
	{ tool: "bash", bytes: Buffer.from("left") },
	{ tool: "ssh", bytes: Buffer.from("right") },
];

function temporaryRoot(prefix: string): string {
	const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	roots.push(directory);
	return directory;
}

function openStore(directory: string, readOnly = false): ManagedSessionDescendantStore {
	const root = managedDirectoryRoot(directory);
	const store = readOnly
		? new ManagedSessionDescendantStore(root, directory, undefined, undefined, undefined, root, "read-only")
		: new ManagedSessionDescendantStore(root, directory);
	stores.push(store);
	return store;
}

async function setupSession(sessionId: string) {
	const localRoot = temporaryRoot("private-attempt-crash-local-");
	const witnessRoot = temporaryRoot("private-attempt-crash-witness-");
	const parent = openStore(localRoot);
	const witness = openStore(witnessRoot);
	try {
		const binding = await issueArtifactSession(parent, witness, sessionId);
		return { localRoot, witnessRoot, generation: binding.generation };
	} finally {
		parent.close();
		witness.close();
	}
}

function intentFilePath(ownerRoot: string, hex: string): string {
	const digits = hex.slice(0, 12).match(/../g)!;
	return path.join(ownerRoot, "+0.shards", ...digits, `${BigInt(`0x${hex}`)}.intent`);
}

function ticketPath(witnessRoot: string, sessionId: string, generation: string, attemptId: string): string {
	const scope = crypto
		.createHash("sha256")
		.update(JSON.stringify(["artifact-private-attempt:v1", sessionId, generation, attemptId]))
		.digest("hex");
	return intentFilePath(witnessRoot, scope);
}

function journalPath(localRoot: string, group: string): string {
	return intentFilePath(localRoot, group.replaceAll("-", ""));
}

async function counter(file: string): Promise<bigint> {
	return Buffer.from(await Bun.file(file).bytes()).readBigUInt64BE(4);
}

async function counters(localRoot: string, witnessRoot: string): Promise<[bigint, bigint]> {
	return [
		await counter(path.join(localRoot, "artifacts-v2", "control", "next-id")),
		await counter(path.join(witnessRoot, "next-id")),
	];
}

async function leafEvidence(file: string) {
	const digest = crypto
		.createHash("sha256")
		.update(await Bun.file(file).bytes())
		.digest("hex");
	return { digest, ino: fs.statSync(file, { bigint: true }).ino };
}

function inspectReadOnly(
	localRoot: string,
	witnessRoot: string,
	sessionId: string,
	generation: string,
	attemptId: string,
) {
	const parent = openStore(localRoot, true);
	const witness = openStore(witnessRoot, true);
	try {
		return inspectPrivateArtifactAttempt(parent, witness, sessionId, generation, attemptId);
	} finally {
		parent.close();
		witness.close();
	}
}

function rejectDuplicate(
	localRoot: string,
	witnessRoot: string,
	sessionId: string,
	generation: string,
	attemptId: string,
): void {
	const parent = openStore(localRoot);
	const witness = openStore(witnessRoot);
	try {
		expect(() => publishPrivateArtifactAttempt(parent, witness, sessionId, generation, attemptId, SLOTS)).toThrow(
			"already_exists",
		);
	} finally {
		parent.close();
		witness.close();
	}
}

const crashScript = `
import { publishPrivateArtifactAttempt } from "./artifact-group-store";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
const parentDir = process.env.PARENT;
const witnessDir = process.env.WITNESS;
const parent = new ManagedSessionDescendantStore(managedDirectoryRoot(parentDir), parentDir);
const witness = new ManagedSessionDescendantStore(managedDirectoryRoot(witnessDir), witnessDir);
const proto = ManagedSessionDescendantStore.prototype;
const publish = proto.publishImmutableArtifact;
proto.publishImmutableArtifact = function (name, bytes) {
	const ticket = this.dir.startsWith(witnessDir + "/+0.shards/") && name.endsWith(".intent");
	const journal = this.dir.startsWith(parentDir + "/+0.shards/") && name.endsWith(".intent");
	if (process.env.STOP_AT === "before-journal" && journal) process.kill(process.pid, "SIGKILL");
	const receipt = publish.call(this, name, bytes);
	if (
		(process.env.STOP_AT === "ticket" && ticket) ||
		(process.env.STOP_AT === "journal" && journal) ||
		(process.env.STOP_AT === "commit" && name === "0.commit")
	) process.kill(process.pid, "SIGKILL");
	return receipt;
};
publishPrivateArtifactAttempt(parent, witness, process.env.SESSION_ID, process.env.GENERATION, process.env.ATTEMPT_ID, [
	{ tool: "bash", bytes: Buffer.from("left") },
	{ tool: "ssh", bytes: Buffer.from("right") },
]);
`;

async function crashPublish(
	stage: CrashStage,
	localRoot: string,
	witnessRoot: string,
	sessionId: string,
	generation: string,
	attemptId: string,
): Promise<void> {
	const child = Bun.spawn([process.execPath, "--no-env-file", "-e", crashScript], {
		cwd: path.join(import.meta.dir, "../src/session/internal"),
		env: {
			...process.env,
			PARENT: localRoot,
			WITNESS: witnessRoot,
			SESSION_ID: sessionId,
			GENERATION: generation,
			ATTEMPT_ID: attemptId,
			STOP_AT: stage,
		},
		timeout: 10000,
		killSignal: "SIGTERM",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (child.signalCode !== "SIGKILL") throw new Error(`unexpected child exit ${child.exitCode}: ${stderr || stdout}`);
}

const raceScript = `
import * as fs from "node:fs";
import { publishPrivateArtifactAttempt } from "./artifact-group-store";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
const parentDir = process.env.PARENT;
const witnessDir = process.env.WITNESS;
const parent = new ManagedSessionDescendantStore(managedDirectoryRoot(parentDir), parentDir);
const witness = new ManagedSessionDescendantStore(managedDirectoryRoot(witnessDir), witnessDir);
const proto = ManagedSessionDescendantStore.prototype;
const publish = proto.publishImmutableArtifact;
let waiting = true;
proto.publishImmutableArtifact = function (name, bytes) {
	if (waiting) {
		if (!this.dir.startsWith(witnessDir + "/+0.shards/") || !name.endsWith(".intent")) throw new Error("expected ticket publication first");
		waiting = false;
		proto.publishImmutableArtifact = publish;
		fs.closeSync(fs.openSync(process.env.READY, "wx"));
		const deadline = Date.now() + 10000;
		while (!fs.existsSync(process.env.GO)) {
			if (Date.now() > deadline) throw new Error("race barrier timed out");
			Bun.sleepSync(5);
		}
	}
	return publish.call(this, name, bytes);
};
try {
	const result = publishPrivateArtifactAttempt(parent, witness, process.env.SESSION_ID, process.env.GENERATION, process.env.ATTEMPT_ID, [
		{ tool: "bash", bytes: Buffer.from("left") },
		{ tool: "ssh", bytes: Buffer.from("right") },
	]);
	fs.writeSync(1, JSON.stringify({ ok: true, result }));
} catch (error) {
	fs.writeSync(1, JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) }));
} finally {
	parent.close();
	witness.close();
}
`;

afterEach(() => {
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("private artifact attempt crash recovery", () => {
	for (const stage of ["ticket", "before-journal", "journal", "commit"] as const) {
		it.serial(
			`restarts read-only after SIGKILL following ${stage} and refuses a duplicate without reserving`,
			async () => {
				const sessionId = "private-crash-session";
				const { localRoot, witnessRoot, generation } = await setupSession(sessionId);
				const attemptId = crypto.randomUUID();
				await crashPublish(stage, localRoot, witnessRoot, sessionId, generation, attemptId);

				const expectedNext = stage === "ticket" ? 0n : 2n;
				expect(await counters(localRoot, witnessRoot)).toEqual([expectedNext, expectedNext]);

				const ticketFile = ticketPath(witnessRoot, sessionId, generation, attemptId);
				expect(fs.existsSync(ticketFile)).toBe(true);
				const ticketBefore = await leafEvidence(ticketFile);

				const restart = inspectReadOnly(localRoot, witnessRoot, sessionId, generation, attemptId);
				const transaction = restart.status === "unknown" ? null : restart.transaction;
				if (stage === "ticket" || stage === "before-journal") {
					expect(restart).toEqual({ status: "unknown" });
					expect(fs.existsSync(path.join(localRoot, "artifacts-v2/payload/+0.shards"))).toBe(false);
				} else {
					if (!transaction) throw new Error(`expected ${stage} transaction`);
					expect(restart.status).toBe(stage === "journal" ? "uncommitted" : "committed");
					expect(transaction).toMatchObject({ generation, start: 0, count: 2 });
					expect(transaction.group).toMatch(UUID);
					if (stage === "commit") {
						if (restart.status !== "committed") throw new Error("expected committed transaction");
						expect(restart.items.map(({ id, tool, untrusted }) => [id, tool, untrusted])).toEqual([
							[0, "bash", false],
							[1, "ssh", true],
						]);
					}
				}

				const journalFile = transaction ? journalPath(localRoot, transaction.group) : null;
				if (stage === "journal" || stage === "commit") {
					if (!journalFile) throw new Error("expected journal location");
					expect(fs.existsSync(journalFile)).toBe(true);
				}
				const journalBefore = journalFile ? await leafEvidence(journalFile) : null;

				rejectDuplicate(localRoot, witnessRoot, sessionId, generation, attemptId);
				expect(await counters(localRoot, witnessRoot)).toEqual([expectedNext, expectedNext]);
				expect(await leafEvidence(ticketFile)).toEqual(ticketBefore);
				if (journalFile && journalBefore) expect(await leafEvidence(journalFile)).toEqual(journalBefore);
				expect(inspectReadOnly(localRoot, witnessRoot, sessionId, generation, attemptId)).toEqual(restart);
			},
			15000,
		);
	}

	it.serial(
		"allows only one process to win a same-attempt race and reserves no extra IDs",
		async () => {
			const sessionId = "private-race-session";
			const { localRoot, witnessRoot, generation } = await setupSession(sessionId);
			const attemptId = crypto.randomUUID();
			const raceDir = temporaryRoot("private-attempt-race-");
			const readyA = path.join(raceDir, "a.ready");
			const readyB = path.join(raceDir, "b.ready");
			const go = path.join(raceDir, "go");
			const spawnChild = (ready: string) =>
				Bun.spawn([process.execPath, "--no-env-file", "-e", raceScript], {
					cwd: path.join(import.meta.dir, "../src/session/internal"),
					env: {
						...process.env,
						PARENT: localRoot,
						WITNESS: witnessRoot,
						SESSION_ID: sessionId,
						GENERATION: generation,
						ATTEMPT_ID: attemptId,
						READY: ready,
						GO: go,
					},
					timeout: 15000,
					stdout: "pipe",
					stderr: "pipe",
				});
			const children = [spawnChild(readyA)];
			try {
				const deadline = Date.now() + 8000;
				for (const ready of [readyA, readyB]) {
					if (ready === readyB) children.push(spawnChild(readyB));
					while (!fs.existsSync(ready)) {
						if (Date.now() > deadline) throw new Error("race children did not become ready");
						await Bun.sleep(10);
					}
				}
				await Bun.write(go, "");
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
					return JSON.parse(stdout) as { ok: boolean; result?: ArtifactGroupIdentity; message?: string };
				});
				const winners = parsed.filter(outcome => outcome.ok);
				const losers = parsed.filter(outcome => !outcome.ok);
				expect(winners).toHaveLength(1);
				expect(losers).toHaveLength(1);
				expect(losers[0]!.message).toBe("already_exists");
				const winner = winners[0]!.result;
				if (!winner) throw new Error("race winner did not return an identity");
				expect(winner).toMatchObject({ generation, start: 0, count: 2 });
				expect(winner.group).toMatch(UUID);

				expect(await counters(localRoot, witnessRoot)).toEqual([2n, 2n]);
				const restart = inspectReadOnly(localRoot, witnessRoot, sessionId, generation, attemptId);
				expect(restart.status).toBe("committed");
				if (restart.status !== "committed") throw new Error("expected committed race winner");
				expect(restart.transaction).toEqual(winner);
				expect(restart.items.map(({ id, tool, untrusted }) => [id, tool, untrusted])).toEqual([
					[0, "bash", false],
					[1, "ssh", true],
				]);
			} finally {
				for (const child of children) {
					if (child.exitCode === null && child.signalCode === null) child.kill();
				}
				await Promise.all(children.map(child => child.exited));
			}
		},
		20000,
	);
});
