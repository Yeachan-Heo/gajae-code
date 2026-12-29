import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import { inspectPrivateArtifactAcceptance } from "../src/session/internal/artifact-acceptance";
import {
	inspectPrivateArtifactAttempt,
	publishPrivateArtifactAttempt,
} from "../src/session/internal/artifact-group-store";
import { issueArtifactSession } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
function open(directory?: string) {
	const dir = directory ?? fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "acceptance-crash-"));
	if (!directory) roots.push(dir);
	const root = managedDirectoryRoot(dir);
	const store = new ManagedSessionDescendantStore(
		root,
		dir,
		undefined,
		undefined,
		undefined,
		root,
		directory ? "read-only" : "read-write",
	);
	stores.push(store);
	return store;
}

afterEach(() => {
	for (const handle of stores.splice(0)) handle.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function intent(root: string, hex: string): string {
	return path.join(root, "+0.shards", ...hex.slice(0, 12).match(/../g)!, `${BigInt(`0x${hex}`)}.intent`);
}

async function evidence(files: string[]) {
	return Promise.all(
		files.map(async file => ({
			ino: fs.statSync(file, { bigint: true }).ino,
			digest: crypto
				.createHash("sha256")
				.update(await Bun.file(file).bytes())
				.digest("hex"),
		})),
	);
}

const crashScript = `
import { recordPrivateArtifactAcceptance } from "./artifact-acceptance";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
const { dirs, mapping, transaction, expected } = JSON.parse(process.env.FIXTURE,
	(key, value) => ["dev", "ino", "nlink", "mtimeNs", "ctimeNs"].includes(key) ? BigInt(value) : value);
const [parent, witness, transcripts] = dirs.map((dir, index) => {
	const root = managedDirectoryRoot(dir);
	return new ManagedSessionDescendantStore(root, dir, undefined, undefined, undefined, root, index === 1 ? "read-write" : "read-only");
});
const proto = ManagedSessionDescendantStore.prototype;
const publish = proto.publishImmutableArtifact;
proto.publishImmutableArtifact = function (name, bytes) {
	const commit = this.dir.startsWith(witness.dir + "/+0.shards/") && name.endsWith(".commit");
	if (commit && process.env.STOP_AT === "before-commit") process.kill(process.pid, "SIGKILL");
	const receipt = publish.call(this, name, bytes);
	if (commit && process.env.STOP_AT === "after-commit") process.kill(process.pid, "SIGKILL");
	return receipt;
};
await recordPrivateArtifactAcceptance({parent, witness, transcripts, ...mapping}, transaction, expected);
`;

describe.skipIf(process.platform !== "linux")("private artifact acceptance crash recovery", () => {
	for (const stage of ["before-commit", "after-commit"] as const) {
		it.serial(
			`inspects exact evidence after SIGKILL ${stage}`,
			async () => {
				const owner = open(),
					proof = open(),
					files = open();
				const sessionId = "acceptance-owner",
					transcriptId = "acceptance-final",
					name = "time_final.jsonl";
				const { generation } = await issueArtifactSession(owner, proof, sessionId);
				const attemptId = crypto.randomUUID();
				const mapping = { sessionId, generation, attemptId, transcriptId, name };
				const transaction = publishPrivateArtifactAttempt(owner, proof, sessionId, generation, attemptId, [
					{ tool: "bash", bytes: Buffer.from("left") },
					null,
				]);
				const header = {
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: transcriptId,
					cwd: "/work",
					timestamp: "2026-06-01",
				};
				files.publishNoReplaceSync(name, Buffer.from(`${JSON.stringify(header)}\n`));
				const expected = files.readExpected(name)!.identity;
				const dirs = [owner.dir, proof.dir, files.dir];
				for (const handle of stores.splice(0)) handle.close();
				const scope = crypto
					.createHash("sha256")
					.update(JSON.stringify(["artifact-private-attempt:v1", sessionId, generation, attemptId]))
					.digest("hex");
				const ticket = intent(dirs[1], scope);
				const commit = ticket.replace(/\.intent$/, ".commit");
				const original = [
					ticket,
					intent(dirs[0], transaction.group.replaceAll("-", "")),
					path.join(dirs[2], name),
					path.join(dirs[0], "artifacts-v2/control/next-id"),
					path.join(dirs[1], "next-id"),
				];
				const before = await evidence(original);
				expect(fs.existsSync(commit)).toBe(false);
				const fixture = JSON.stringify({ dirs, mapping, transaction, expected }, (_, value) =>
					typeof value === "bigint" ? String(value) : value,
				);
				const child = Bun.spawn([process.execPath, "--no-env-file", "-e", crashScript], {
					cwd: path.join(import.meta.dir, "../src/session/internal"),
					env: { ...process.env, FIXTURE: fixture, STOP_AT: stage },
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
				if (child.signalCode !== "SIGKILL")
					throw new Error(`unexpected child exit ${child.exitCode}: ${stderr || stdout}`);
				const accepted = stage === "after-commit";
				expect(fs.existsSync(commit)).toBe(accepted);
				const receipt = accepted ? await evidence([commit]) : undefined;
				const parent = open(dirs[0]),
					witness = open(dirs[1]),
					transcripts = open(dirs[2]);
				const result = await inspectPrivateArtifactAcceptance({ parent, witness, transcripts, ...mapping });
				expect(result).toEqual(accepted ? { status: "accepted", transaction } : { status: "unknown" });
				expect(inspectPrivateArtifactAttempt(parent, witness, sessionId, generation, attemptId)).toMatchObject({
					status: "committed",
					transaction,
				});
				expect(await evidence(original)).toEqual(before);
				if (accepted) expect(await evidence([commit])).toEqual(receipt);
				else expect(fs.existsSync(commit)).toBe(false);
			},
			15000,
		);
	}
});
