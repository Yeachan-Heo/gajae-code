import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import {
	type HostedArtifactAcceptanceTarget,
	inspectHostedArtifactAcceptance,
} from "../src/session/internal/artifact-acceptance";
import {
	type HostedArtifactAttemptTarget,
	inspectHostedArtifactAttempt,
} from "../src/session/internal/artifact-group-store";
import {
	createHostedArtifactSession,
	inspectHostedArtifactSession,
} from "../src/session/internal/artifact-host-checkpoint";
import { readArtifactSessionReceipt } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const sessionId = "hosted-acceptance-owner";
const transcriptId = "hosted-acceptance-child";
const ownerName = `time_${sessionId}.jsonl`;
const childName = `time_${transcriptId}.jsonl`;

function temporaryRoot(prefix: string): string {
	const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	roots.push(directory);
	return directory;
}

type Directories = Record<"host" | "parent" | "witness" | "owner" | "child", string>;

function freshRoots(): Directories {
	const make = (lane: string) => temporaryRoot(`hosted-acceptance-${lane}-`);
	return {
		host: make("host"),
		parent: make("parent"),
		witness: make("witness"),
		owner: make("owner"),
		child: make("child"),
	};
}

function open(directory: string, readOnly = false): ManagedSessionDescendantStore {
	const root = managedDirectoryRoot(directory);
	const store = new ManagedSessionDescendantStore(
		root,
		directory,
		undefined,
		undefined,
		undefined,
		root,
		readOnly ? "read-only" : "read-write",
	);
	stores.push(store);
	return store;
}

function acceptanceTarget(dirs: Directories, generation: string, attemptId: string): HostedArtifactAcceptanceTarget {
	const owner: HostedArtifactAttemptTarget = {
		host: open(dirs.host, true),
		parent: open(dirs.parent, true),
		witness: open(dirs.witness, true),
		transcripts: open(dirs.owner, true),
		sessionId,
		name: ownerName,
		generation,
		attemptId,
	};
	return { owner, transcripts: open(dirs.child, true), name: childName, transcriptId };
}

function decisionPath(rootDir: string, generation: string, attemptId: string): string {
	const scope = crypto
		.createHash("sha256")
		.update(JSON.stringify(["artifact-hosted-attempt:v1", sessionId, generation, attemptId]))
		.digest("hex");
	return path.join(rootDir, "+0.shards", ...scope.slice(0, 12).match(/../g)!, `${BigInt(`0x${scope}`)}.commit`);
}

async function snapshot(dirs: Directories): Promise<string> {
	const hash = crypto.createHash("sha256");
	for (const rootDir of Object.values(dirs)) {
		for (const entry of fs.readdirSync(rootDir, { recursive: true, encoding: "utf8" }).sort()) {
			const file = path.join(rootDir, entry),
				stat = fs.lstatSync(file, { bigint: true });
			hash.update(
				[file, stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"),
			);
			if (stat.isFile()) hash.update(await Bun.file(file).bytes());
		}
	}
	return hash.digest("hex");
}

const crashScript = `
import { recordHostedArtifactAcceptance } from "./artifact-acceptance";
import { publishHostedArtifactAttempt } from "./artifact-group-store";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
const open = dir => new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir), hostDir = process.env.HOST_ROOT;
const owner = {
	host: open(hostDir), parent: open(process.env.PARENT_ROOT),
	witness: open(process.env.WITNESS_ROOT), transcripts: open(process.env.OWNER_ROOT),
	sessionId: process.env.SESSION_ID, name: process.env.OWNER_NAME,
	generation: process.env.GENERATION, attemptId: process.env.ATTEMPT_ID,
};
const transcripts = open(process.env.CHILD_ROOT), stop = process.env.STOP_AT;
const kill = () => process.kill(process.pid, "SIGKILL");
const proto = ManagedSessionDescendantStore.prototype, publish = proto.publishImmutableArtifact;
proto.publishImmutableArtifact = function (name, bytes) {
	const decision = this.dir.startsWith(hostDir + "/+0.shards/") && name.endsWith(".commit") && bytes.length === 36;
	if (decision && stop === "before-commit") kill();
	const receipt = publish.call(this, name, bytes);
	if (decision && stop === "after-commit") kill();
	return receipt;
};
const transaction = publishHostedArtifactAttempt(owner, [
	{ tool: "bash", bytes: Buffer.from("left") }, { tool: "ssh", bytes: Buffer.from("right") },
]);
const expected = JSON.parse(process.env.EXPECTED, (key, value) =>
	["dev", "ino", "nlink", "mtimeNs", "ctimeNs"].includes(key) ? BigInt(value) : value);
await recordHostedArtifactAcceptance(
	{ owner, transcripts, name: process.env.CHILD_NAME, transcriptId: process.env.TRANSCRIPT_ID },
	transaction, expected, new AbortController().signal,
);
`;

afterEach(() => {
	for (const handle of stores.splice(0)) handle.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("hosted artifact acceptance crash recovery", () => {
	for (const stage of ["before-commit", "after-commit"] as const) {
		it.serial(
			`inspects exact evidence after SIGKILL ${stage}`,
			async () => {
				const dirs = freshRoots();
				const hostTarget = {
					host: open(dirs.host),
					parent: open(dirs.parent),
					witness: open(dirs.witness),
					transcripts: open(dirs.owner),
					sessionId,
					name: ownerName,
				};
				await createHostedArtifactSession(hostTarget, "/work");
				expect(await inspectHostedArtifactSession(hostTarget)).toBe("verified");
				const generation = readArtifactSessionReceipt(hostTarget.parent, hostTarget.witness, sessionId).generation;
				const child = open(dirs.child);
				const header = {
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: transcriptId,
					cwd: "/work",
					timestamp: "2026-06-01",
				};
				child.publishNoReplaceSync(childName, Buffer.from(`${JSON.stringify(header)}\n`));
				const expected = child.readExpected(childName)!.identity;
				const attemptId = crypto.randomUUID();
				const decision = decisionPath(dirs.host, generation, attemptId);
				expect(fs.existsSync(decision)).toBe(false);
				for (const handle of stores.splice(0)) handle.close();
				const spawned = Bun.spawn([process.execPath, "--no-env-file", "-e", crashScript], {
					cwd: path.join(import.meta.dir, "../src/session/internal"),
					env: {
						...process.env,
						HOST_ROOT: dirs.host,
						PARENT_ROOT: dirs.parent,
						WITNESS_ROOT: dirs.witness,
						OWNER_ROOT: dirs.owner,
						CHILD_ROOT: dirs.child,
						SESSION_ID: sessionId,
						OWNER_NAME: ownerName,
						CHILD_NAME: childName,
						TRANSCRIPT_ID: transcriptId,
						GENERATION: generation,
						ATTEMPT_ID: attemptId,
						STOP_AT: stage,
						EXPECTED: JSON.stringify(expected, (_, value) => (typeof value === "bigint" ? String(value) : value)),
					},
					timeout: 10000,
					killSignal: "SIGTERM",
					stdout: "pipe",
					stderr: "pipe",
				});
				const [stdout, stderr] = await Promise.all([
					new Response(spawned.stdout).text(),
					new Response(spawned.stderr).text(),
					spawned.exited,
				]);
				if (spawned.signalCode !== "SIGKILL")
					throw new Error(`unexpected child exit ${spawned.exitCode}: ${stderr || stdout}`);
				const accepted = stage === "after-commit";
				expect(fs.existsSync(decision)).toBe(accepted);
				if (accepted) {
					const stat = fs.lstatSync(decision);
					expect([stat.size, stat.nlink]).toEqual([36, 1]);
				}
				const before = await snapshot(dirs);
				const target = acceptanceTarget(dirs, generation, attemptId);
				const attempt = inspectHostedArtifactAttempt(target.owner);
				expect(attempt).toMatchObject({ status: "committed", transaction: { generation } });
				if (attempt.status !== "committed") throw new Error("expected_committed_group");
				const result = await inspectHostedArtifactAcceptance(target, new AbortController().signal);
				expect(result).toEqual(
					accepted ? { status: "accepted", transaction: attempt.transaction } : { status: "unknown" },
				);
				expect(await inspectHostedArtifactAcceptance(target, new AbortController().signal)).toEqual(result);
				expect(await snapshot(dirs)).toBe(before);
			},
			15000,
		);
	}
});
