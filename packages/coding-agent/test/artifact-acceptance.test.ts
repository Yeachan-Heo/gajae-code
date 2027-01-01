import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import {
	type ArtifactAcceptanceTarget,
	inspectPrivateArtifactAcceptance,
	recordPrivateArtifactAcceptance,
} from "../src/session/internal/artifact-acceptance";
import { publishPrivateArtifactAttempt } from "../src/session/internal/artifact-group-store";
import { issueArtifactSession } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const sessionId = "artifact-owner";
const transcriptId = "child-session";
const name = "time_child-session.jsonl";
const slots = [{ tool: "bash", bytes: Buffer.from("sample") }, null];
const stores: ManagedSessionDescendantStore[] = [];
const roots: string[] = [];

function open(directory?: string) {
	const dir = directory ?? fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-acceptance-"));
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

function transcriptBytes(id: string): Buffer {
	const timestamp = "2026-06-01";
	const lines = [
		{ type: "session", id, version: CURRENT_SESSION_VERSION, cwd: "/work", timestamp },
		{ type: "message", id: "999", parentId: null, timestamp, message: { role: "toolResult", artifactId: "0" } },
	];
	return Buffer.from(`${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
}

async function snapshot() {
	const hash = crypto.createHash("sha256");
	for (const root of roots) {
		for (const entry of fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
			const file = path.join(root, entry);
			const stat = fs.lstatSync(file, { bigint: true });
			hash.update(
				[file, stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"),
			);
			if (stat.isFile()) hash.update(await Bun.file(file).bytes());
		}
	}
	return hash.digest("hex");
}

async function setup() {
	const parent = open(),
		witness = open(),
		transcripts = open();
	const { generation, payload } = await issueArtifactSession(parent, witness, sessionId);
	const attemptId = crypto.randomUUID();
	const transaction = publishPrivateArtifactAttempt(parent, witness, sessionId, generation, attemptId, slots);
	transcripts.publishNoReplaceSync(name, transcriptBytes(transcriptId));
	const target: ArtifactAcceptanceTarget = {
		parent,
		witness,
		sessionId,
		generation,
		attemptId,
		transcripts,
		name,
		transcriptId,
	};
	const expected = transcripts.readExpected(name)!.identity;
	const scope = crypto
		.createHash("sha256")
		.update(JSON.stringify(["artifact-private-attempt:v1", sessionId, generation, attemptId]))
		.digest("hex");
	const receipt = path.join(
		witness.dir,
		"+0.shards",
		...scope.slice(0, 12).match(/../g)!,
		`${BigInt(`0x${scope}`)}.commit`,
	);
	const body = path.join(payload.canonicalPath, "+0.shards/00/00/00/00/00/00/0.body");
	return { target, transaction, expected, receipt, body, file: path.join(transcripts.dir, name) };
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("private artifact acceptance", () => {
	it.serial("requires a separate decision and resumes without opening recovery or modifying evidence", async () => {
		const { target, transaction, expected, receipt } = await setup();
		expect(await inspectPrivateArtifactAcceptance(target)).toEqual({ status: "unknown" });
		await recordPrivateArtifactAcceptance(target, transaction, expected);
		const stat = fs.lstatSync(receipt);
		expect(stat.size).toBe(36);
		expect(stat.nlink).toBe(1);
		expect(stat.mode & 0o777).toBe(0o600);
		await expect(recordPrivateArtifactAcceptance(target, transaction, expected)).rejects.toThrow("already_exists");
		expect(fs.lstatSync(receipt).ino).toBe(stat.ino);
		for (const store of stores.splice(0)) store.close();
		const before = await snapshot();
		const recovery = vi.spyOn(native, "openRecoveryFsRootExpected");
		const readTarget = { ...target, parent: open(roots[0]), witness: open(roots[1]), transcripts: open(roots[2]) };
		expect(await inspectPrivateArtifactAcceptance(readTarget)).toEqual({ status: "accepted", transaction });
		expect(recovery).not.toHaveBeenCalled();
		expect(await snapshot()).toBe(before);
	});

	it("refuses wrong authority, group, snapshot, header and hardlinks before writing", async () => {
		const { target, transaction, expected, receipt, file } = await setup();
		await expect(
			recordPrivateArtifactAcceptance({ ...target, witness: open(target.witness.dir) }, transaction, expected),
		).rejects.toThrow();
		await expect(
			recordPrivateArtifactAcceptance(target, { ...transaction, group: crypto.randomUUID() }, expected),
		).rejects.toThrow("artifact_acceptance_group_mismatch");
		await expect(
			recordPrivateArtifactAcceptance(target, transaction, { ...expected, ino: expected.ino + 1n }),
		).rejects.toThrow("artifact_transcript_changed");
		await expect(
			recordPrivateArtifactAcceptance(target, transaction, { ...expected, sha256: "0".repeat(64) }),
		).rejects.toThrow("artifact_transcript_changed");
		await expect(
			recordPrivateArtifactAcceptance({ ...target, transcriptId: sessionId }, transaction, expected),
		).rejects.toThrow("invalid_artifact_transcript");
		fs.linkSync(file, `${file}.peer`);
		await expect(recordPrivateArtifactAcceptance(target, transaction, expected)).rejects.toThrow();
		expect(fs.existsSync(receipt)).toBe(false);
	});

	for (const change of [
		"replacement",
		"append",
		"receipt damage",
		"group damage",
		"ticket replacement",
		"missing receipt",
	]) {
		it(`returns unknown after ${change}`, async () => {
			const { target, transaction, expected, file, receipt, body } = await setup();
			await recordPrivateArtifactAcceptance(target, transaction, expected);
			if (change === "replacement" || change === "ticket replacement") {
				const source = change === "replacement" ? file : receipt.replace(/\.commit$/, ".intent");
				fs.copyFileSync(source, `${source}.next`, fs.constants.COPYFILE_EXCL);
				fs.renameSync(`${source}.next`, source);
			} else if (change === "append") {
				await Bun.write(
					file,
					Buffer.concat([
						transcriptBytes(transcriptId),
						Buffer.from('{"type":"header_patch","patch":{"title":"later"}}\n'),
					]),
				);
			} else if (change === "missing receipt") fs.unlinkSync(receipt);
			else {
				const leaf = change === "receipt damage" ? receipt : body;
				const bytes = await Bun.file(leaf).bytes();
				bytes[bytes.length - 1] ^= 1;
				await Bun.write(leaf, bytes);
			}
			expect(await inspectPrivateArtifactAcceptance(target)).toEqual({ status: "unknown" });
		});
	}

	it("keeps independent attempts and different final paths separate", async () => {
		const { target, transaction, expected } = await setup();
		await recordPrivateArtifactAcceptance(target, transaction, expected);
		const { parent, witness, transcripts, generation } = target;
		const otherName = "time_other.jsonl";
		transcripts.publishNoReplaceSync(otherName, transcriptBytes("other"));
		const alternate = { ...target, name: otherName, transcriptId: "other" };
		await expect(
			recordPrivateArtifactAcceptance(alternate, transaction, transcripts.readExpected(otherName)!.identity),
		).rejects.toThrow("already_exists");
		const otherStore = open();
		otherStore.publishNoReplaceSync(name, transcriptBytes(transcriptId));
		const attemptId = crypto.randomUUID();
		const second = publishPrivateArtifactAttempt(parent, witness, sessionId, generation, attemptId, slots);
		for (const other of [alternate, { ...target, transcripts: otherStore }, { ...target, attemptId }]) {
			expect(await inspectPrivateArtifactAcceptance(other)).toEqual({ status: "unknown" });
		}
		const otherTarget = { ...target, attemptId, transcripts: otherStore };
		await recordPrivateArtifactAcceptance(otherTarget, second, otherStore.readExpected(name)!.identity);
		expect(await inspectPrivateArtifactAcceptance(otherTarget)).toEqual({ status: "accepted", transaction: second });
		expect(await inspectPrivateArtifactAcceptance(target)).toEqual({ status: "accepted", transaction });
	});
});
