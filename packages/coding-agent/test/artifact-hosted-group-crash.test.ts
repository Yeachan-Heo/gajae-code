import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ArtifactGroupBody,
	type HostedArtifactAttemptTarget,
	inspectHostedArtifactAttempt,
	inspectHostedWriterWork,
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

type CrashStage =
	| "ticket"
	| "host-replace"
	| "witness-replace"
	| "local-replace"
	| "journal"
	| "intent"
	| "body"
	| "reference"
	| "before-commit"
	| "after-commit";

interface Scenario {
	readonly stage: CrashStage;
	readonly status: "unknown" | "uncommitted" | "committed";
	readonly counters: readonly [bigint, bigint, bigint];
	readonly checkpoint: "verified" | "unknown";
	readonly reissueError: string;
	readonly journal: boolean;
	readonly commit: boolean;
}

interface HostedRoots {
	readonly host: string;
	readonly parent: string;
	readonly witness: string;
	readonly transcripts: string;
}

const roots: string[] = [];

const sessionId = "hosted-crash-session";
const name = `time_${sessionId}.jsonl`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLOTS: readonly (ArtifactGroupBody | null)[] = [
	{ tool: "bash", bytes: Buffer.from("left") },
	{ tool: "ssh", bytes: Buffer.from("right") },
];

const scenarios: readonly Scenario[] = [
	// Counters are [host checkpoint, witness next-id, local next-id] for two slots.
	{
		stage: "ticket",
		status: "unknown",
		counters: [0n, 0n, 0n],
		checkpoint: "verified",
		reissueError: "already_exists",
		journal: false,
		commit: false,
	},
	{
		stage: "host-replace",
		status: "unknown",
		counters: [2n, 0n, 0n],
		checkpoint: "unknown",
		reissueError: "artifact_host_counter_mismatch",
		journal: false,
		commit: false,
	},
	{
		stage: "witness-replace",
		status: "unknown",
		counters: [2n, 2n, 0n],
		checkpoint: "unknown",
		reissueError: "artifact_id_witness_mismatch",
		journal: false,
		commit: false,
	},
	{
		stage: "local-replace",
		status: "unknown",
		counters: [2n, 2n, 2n],
		checkpoint: "verified",
		reissueError: "already_exists",
		journal: false,
		commit: false,
	},
	...(["journal", "intent", "body", "reference", "before-commit"] as const).map(
		(stage): Scenario => ({
			stage,
			status: "uncommitted",
			counters: [2n, 2n, 2n],
			checkpoint: "verified",
			reissueError: "already_exists",
			journal: true,
			commit: false,
		}),
	),
	{
		stage: "after-commit",
		status: "committed",
		counters: [2n, 2n, 2n],
		checkpoint: "verified",
		reissueError: "already_exists",
		journal: true,
		commit: true,
	},
];

function temporaryRoot(prefix: string): string {
	const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	roots.push(directory);
	return directory;
}

function freshRoots(prefix: string): HostedRoots {
	return {
		host: temporaryRoot(`${prefix}host-`),
		parent: temporaryRoot(`${prefix}parent-`),
		witness: temporaryRoot(`${prefix}witness-`),
		transcripts: temporaryRoot(`${prefix}transcripts-`),
	};
}

function openStore(directory: string, readOnly = false): ManagedSessionDescendantStore {
	const root = managedDirectoryRoot(directory);
	return readOnly
		? new ManagedSessionDescendantStore(root, directory, undefined, undefined, undefined, root, "read-only")
		: new ManagedSessionDescendantStore(root, directory);
}

function openTarget(hosted: HostedRoots, readOnly: boolean): HostedArtifactTarget {
	return {
		host: openStore(hosted.host, readOnly),
		parent: openStore(hosted.parent, readOnly),
		witness: openStore(hosted.witness, readOnly),
		transcripts: openStore(hosted.transcripts, readOnly),
		sessionId,
		name,
	};
}

function attemptTarget(
	hosted: HostedRoots,
	readOnly: boolean,
	generation: string,
	attemptId: string,
): HostedArtifactAttemptTarget {
	return { ...openTarget(hosted, readOnly), generation, attemptId };
}

function closeTarget(target: HostedArtifactTarget): void {
	target.transcripts.close();
	target.witness.close();
	target.parent.close();
	target.host.close();
}

async function setupSession(): Promise<{ hosted: HostedRoots; generation: string }> {
	const hosted = freshRoots("artifact-hosted-crash-");
	const cwd = temporaryRoot("artifact-hosted-crash-cwd-");
	const target = openTarget(hosted, false);
	try {
		await createHostedArtifactSession(target, cwd);
		expect(await inspectHostedArtifactSession(target)).toBe("verified");
		return { hosted, generation: readArtifactSessionReceipt(target.parent, target.witness, sessionId).generation };
	} finally {
		closeTarget(target);
	}
}

function intentPath(ownerRoot: string, hex: string): string {
	const digits = hex.slice(0, 12).match(/../g)!;
	return path.join(ownerRoot, "+0.shards", ...digits, `${BigInt(`0x${hex}`)}.intent`);
}

function hostedTicketPath(hostRoot: string, generation: string, attemptId: string): string {
	const scope = crypto
		.createHash("sha256")
		.update(JSON.stringify(["artifact-hosted-attempt:v1", sessionId, generation, attemptId]))
		.digest("hex");
	return intentPath(hostRoot, scope);
}

function journalPath(localRoot: string, group: string): string {
	return intentPath(localRoot, group.replaceAll("-", ""));
}

function commitPath(localRoot: string, id: number): string {
	const hex = Math.floor(id / 64)
		.toString(16)
		.padStart(12, "0");
	return path.join(localRoot, "artifacts-v2", "payload", "+0.shards", ...hex.match(/../g)!, `${id}.commit`);
}

async function counter(file: string): Promise<bigint> {
	return Buffer.from(await Bun.file(file).bytes()).readBigUInt64BE(4);
}

async function counters(hosted: HostedRoots): Promise<readonly [bigint, bigint, bigint]> {
	return [
		await counter(path.join(hosted.host, "artifact-checkpoint")),
		await counter(path.join(hosted.witness, "next-id")),
		await counter(path.join(hosted.parent, "artifacts-v2", "control", "next-id")),
	];
}

async function leafEvidence(file: string) {
	const digest = crypto
		.createHash("sha256")
		.update(await Bun.file(file).bytes())
		.digest("hex");
	return { digest, ino: fs.statSync(file, { bigint: true }).ino };
}

async function inspectRestart(hosted: HostedRoots, generation: string, attemptId: string) {
	const target = attemptTarget(hosted, true, generation, attemptId);
	try {
		return {
			checkpoint: await inspectHostedArtifactSession(target),
			attempt: inspectHostedArtifactAttempt(target),
		};
	} finally {
		closeTarget(target);
	}
}

function rejectReissue(hosted: HostedRoots, generation: string, attemptId: string, error: string): void {
	const target = attemptTarget(hosted, false, generation, attemptId);
	try {
		expect(() => publishHostedArtifactAttempt(target, SLOTS)).toThrow(error);
	} finally {
		closeTarget(target);
	}
}

const crashScript = `
import { openHostedWorkerPublisher, publishHostedArtifactAttempt } from "./artifact-group-store";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
const open = (dir) => new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
const hostDir = process.env.HOST_ROOT;
const parentDir = process.env.PARENT_ROOT;
const witnessDir = process.env.WITNESS_ROOT;
const host = open(hostDir);
const parent = open(parentDir);
const witness = open(witnessDir);
const target = {
	host,
	parent,
	witness,
	transcripts: open(process.env.TRANSCRIPTS_ROOT),
	sessionId: process.env.SESSION_ID,
	name: process.env.NAME,
	generation: process.env.GENERATION,
	attemptId: process.env.ATTEMPT_ID,
};
const stop = process.env.STOP_AT;
const kill = () => process.kill(process.pid, "SIGKILL");
const proto = ManagedSessionDescendantStore.prototype;
const publish = proto.publishImmutableArtifact;
proto.publishImmutableArtifact = function (name, bytes) {
	const ticket = this.dir.startsWith(hostDir + "/+0.shards/") && name.endsWith(".intent");
	const journal = this.dir.startsWith(parentDir + "/+0.shards/") && name.endsWith(".intent");
	const commit = this.dir.startsWith(parentDir + "/artifacts-v2/payload/+0.shards/") && name.endsWith(".commit");
	if (stop === "before-commit" && commit) kill();
	const result = publish.call(this, name, bytes);
	if (
		(stop === "ticket" && ticket) ||
		(stop === "journal" && journal) ||
		(stop === "intent" && name === "0.intent") ||
		(stop === "body" && name === "0.body") ||
		(stop === "reference" && name === "0.ref") ||
		(stop === "after-commit" && commit)
	)
		kill();
	return result;
};
const replace = proto.replaceExpected;
proto.replaceExpected = function (...args) {
	const result = replace.apply(this, args);
	const lane =
		this === host
			? args[0] === "artifact-work" ? "work" : "host"
			: this === witness
				? "witness"
				: this.dir === parentDir + "/artifacts-v2/control"
					? "local"
					: null;
	if (lane && stop === lane + "-replace") kill();
	return result;
};
const publishNoReplace = proto.publishNoReplaceSync;
proto.publishNoReplaceSync = function (relativePath, bytes, ...rest) {
	if (stop === "work-before" && relativePath === "artifact-work") kill();
	const result = publishNoReplace.call(this, relativePath, bytes, ...rest);
	if (stop === "work-init" && relativePath === "artifact-work") kill();
	return result;
};
const slots = [
	{ tool: "bash", bytes: Buffer.from("left") },
	{ tool: "ssh", bytes: Buffer.from("right") },
];
if (process.env.USE_WORK_SLOT === "1") openHostedWorkerPublisher(target).publish(target.attemptId, slots);
else publishHostedArtifactAttempt(target, slots);
`;

async function crashPublish(
	stage: CrashStage | "work-before" | "work-init" | "work-replace",
	hosted: HostedRoots,
	generation: string,
	attemptId: string,
	worker = false,
): Promise<void> {
	const child = Bun.spawn([process.execPath, "--no-env-file", "-e", crashScript], {
		cwd: path.join(import.meta.dir, "../src/session/internal"),
		env: {
			...process.env,
			HOST_ROOT: hosted.host,
			PARENT_ROOT: hosted.parent,
			WITNESS_ROOT: hosted.witness,
			TRANSCRIPTS_ROOT: hosted.transcripts,
			SESSION_ID: sessionId,
			NAME: name,
			GENERATION: generation,
			ATTEMPT_ID: attemptId,
			STOP_AT: stage,
			USE_WORK_SLOT: worker ? "1" : "0",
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

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("hosted artifact group crash recovery", () => {
	for (const stage of ["work-before", "work-init", "work-replace", ...scenarios.map(s => s.stage)] as const) {
		it.serial(
			`locates worker work without an attempt ID after SIGKILL at ${stage}`,
			async () => {
				const { hosted, generation } = await setupSession();
				const attemptId = crypto.randomUUID();
				await crashPublish(stage, hosted, generation, attemptId, true);
				const scenario = scenarios.find(s => s.stage === stage);
				const expected = scenario?.counters ?? [0n, 0n, 0n];
				expect(await counters(hosted)).toEqual(expected);
				expect(fs.existsSync(hostedTicketPath(hosted.host, generation, attemptId))).toBe(
					stage !== "work-before" && stage !== "work-init" && stage !== "work-replace",
				);
				const file = path.join(hosted.host, "artifact-work");
				const exists = fs.existsSync(file);
				expect(exists).toBe(stage !== "work-before");
				const before = exists ? await leafEvidence(file) : null;
				const reader = openTarget(hosted, true);
				try {
					const result = inspectHostedWriterWork({ ...reader, generation });
					if (stage === "work-before" || stage === "work-init") expect(result).toEqual({ status: "unknown" });
					else if (scenario?.checkpoint === "unknown") expect(result).toEqual({ status: "unknown" });
					else {
						expect(result).toMatchObject({
							status: "located",
							attemptId,
							start: 0,
							count: 2,
							inspection: { status: scenario?.status ?? "unknown" },
						});
						if (result.status === "located")
							expect(result.inspection).toEqual(
								inspectHostedArtifactAttempt({ ...reader, generation, attemptId }),
							);
					}
				} finally {
					closeTarget(reader);
				}
				expect(exists ? await leafEvidence(file) : null).toEqual(before);
				expect(await counters(hosted)).toEqual(expected);
				if (stage === "work-before") {
					const writable = openTarget(hosted, false);
					try {
						const writer = openHostedWorkerPublisher(writable);
						try {
							const transaction = writer.publish(attemptId, [{ tool: "bash", bytes: Buffer.from("resumed") }]);
							expect(transaction).toMatchObject({ start: 0, count: 1 });
						} finally {
							writer.close();
						}
					} finally {
						closeTarget(writable);
					}
					expect(await counters(hosted)).toEqual([1n, 1n, 1n]);
				} else if (stage === "work-init" || stage === "work-replace") {
					const writable = openTarget(hosted, false);
					try {
						expect(() => openHostedWorkerPublisher(writable)).toThrow("destination_conflict");
					} finally {
						closeTarget(writable);
					}
					expect(await counters(hosted)).toEqual(expected);
				}
			},
			15000,
		);
	}

	for (const scenario of scenarios) {
		it.serial(
			`restarts read-only as ${scenario.status} after SIGKILL at ${scenario.stage} and refuses reissue`,
			async () => {
				const { hosted, generation } = await setupSession();
				const attemptId = crypto.randomUUID();
				await crashPublish(scenario.stage, hosted, generation, attemptId);

				expect(await counters(hosted)).toEqual(scenario.counters);
				const ticketFile = hostedTicketPath(hosted.host, generation, attemptId);
				expect(fs.existsSync(ticketFile)).toBe(true);
				const ticketBefore = await leafEvidence(ticketFile);

				const restart = await inspectRestart(hosted, generation, attemptId);
				expect(restart.checkpoint).toBe(scenario.checkpoint);
				const { attempt } = restart;
				const transaction = attempt.status === "unknown" ? null : attempt.transaction;
				if (scenario.status === "unknown") {
					expect(attempt).toEqual({ status: "unknown" });
					expect(fs.existsSync(path.join(hosted.parent, "artifacts-v2/payload/+0.shards"))).toBe(false);
				} else {
					if (!transaction || attempt.status === "unknown")
						throw new Error(`expected ${scenario.status} transaction`);
					expect(attempt.status).toBe(scenario.status);
					expect(transaction).toMatchObject({ generation, start: 0, count: 2 });
					expect(transaction.group).toMatch(UUID);
					if (attempt.status === "committed") {
						expect(attempt.items.map(({ id, tool, untrusted }) => [id, tool, untrusted])).toEqual([
							[0, "bash", false],
							[1, "ssh", true],
						]);
					}
				}

				const ticket = Buffer.from(await Bun.file(ticketFile).bytes());
				expect(ticket.toString("ascii", 0, 4)).toBe("APT1");
				const group = ticket.toString("ascii", 4, 40);
				expect(group).toMatch(UUID);
				if (transaction) expect(transaction.group).toBe(group);
				const journalFile = journalPath(hosted.parent, group);
				expect(fs.existsSync(journalFile)).toBe(scenario.journal);
				const journalBefore = scenario.journal ? await leafEvidence(journalFile) : null;
				const commitFile = commitPath(hosted.parent, transaction?.start ?? 0);
				expect(fs.existsSync(commitFile)).toBe(scenario.commit);
				const commitBefore = scenario.commit ? await leafEvidence(commitFile) : null;

				rejectReissue(hosted, generation, attemptId, scenario.reissueError);
				expect(await counters(hosted)).toEqual(scenario.counters);
				expect(await leafEvidence(ticketFile)).toEqual(ticketBefore);
				if (journalBefore) expect(await leafEvidence(journalFile)).toEqual(journalBefore);
				if (commitBefore) expect(await leafEvidence(commitFile)).toEqual(commitBefore);
				expect(await inspectRestart(hosted, generation, attemptId)).toEqual(restart);
				const next = openTarget(hosted, false);
				try {
					if (scenario.checkpoint === "verified") {
						expect(await reserveHostedArtifactIds(next, 1)).toBe(Number(scenario.counters[0]));
					} else {
						await expect(reserveHostedArtifactIds(next, 1)).rejects.toThrow(scenario.reissueError);
						expect(await counters(hosted)).toEqual(scenario.counters);
					}
				} finally {
					closeTarget(next);
				}
			},
			15000,
		);
	}
});
