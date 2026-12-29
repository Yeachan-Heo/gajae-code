import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import {
	type HostedArtifactAcceptanceTarget,
	inspectAcceptedArtifactGroup,
	inspectHostedArtifactAcceptance,
	recordHostedArtifactAcceptance as record,
} from "../src/session/internal/artifact-acceptance";
import {
	type HostedArtifactAttemptTarget,
	publishHostedArtifactAttempt,
} from "../src/session/internal/artifact-group-store";
import {
	createHostedArtifactSession,
	type HostedArtifactTarget,
	reserveHostedArtifactIds,
} from "../src/session/internal/artifact-host-checkpoint";
import { readArtifactSessionReceipt } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const sessionId = "hosted-acceptance";
const childId = "hosted-child";
const ownerName = `time_${sessionId}.jsonl`;
const childName = `time_${childId}.jsonl`;
const slots = [{ tool: "bash", bytes: Buffer.from("sample") }, null];
const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

function temporaryRoot(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	roots.push(dir);
	return dir;
}

function openStore(dir: string, mode: "read-only" | "read-write" = "read-write") {
	const root = managedDirectoryRoot(dir);
	const store = new ManagedSessionDescendantStore(root, dir, undefined, undefined, undefined, root, mode);
	stores.push(store);
	return store;
}

function transcriptBytes(id: string, title = ""): Buffer {
	const timestamp = "2026-06-01";
	const header = { type: "session", id, version: CURRENT_SESSION_VERSION, cwd: "/work", timestamp, title };
	const message = {
		type: "message",
		id: "999",
		parentId: null,
		timestamp,
		message: { role: "toolResult", artifactId: "0" },
	};
	return Buffer.from(`${[header, message].map(line => JSON.stringify(line)).join("\n")}\n`);
}

interface ReopenTarget {
	dirs: Record<"host" | "parent" | "witness" | "owner" | "child", string>;
	generation: string;
	attemptId: string;
}

async function setup(bytes?: Buffer) {
	const dirs = {
		host: temporaryRoot("hosted-acceptance-host-"),
		parent: temporaryRoot("hosted-acceptance-parent-"),
		witness: temporaryRoot("hosted-acceptance-witness-"),
		owner: temporaryRoot("hosted-acceptance-owner-"),
		child: temporaryRoot("hosted-acceptance-child-"),
		cwd: temporaryRoot("hosted-acceptance-cwd-"),
	};
	const target: HostedArtifactTarget = {
		host: openStore(dirs.host),
		parent: openStore(dirs.parent),
		witness: openStore(dirs.witness),
		transcripts: openStore(dirs.owner),
		sessionId,
		name: ownerName,
	};
	await createHostedArtifactSession(target, dirs.cwd);
	const generation = readArtifactSessionReceipt(target.parent, target.witness, sessionId).generation;
	const attemptId = crypto.randomUUID();
	const transaction = publishHostedArtifactAttempt({ ...target, generation, attemptId }, slots);
	const child = openStore(dirs.child);
	child.publishNoReplaceSync(childName, bytes ?? transcriptBytes(childId));
	const expected = child.readExpected(childName)!.identity;
	for (const store of stores.splice(0)) store.close();
	const scope = crypto
		.createHash("sha256")
		.update(JSON.stringify(["artifact-hosted-attempt:v1", sessionId, generation, attemptId]))
		.digest("hex");
	const ticket = path.join(
		dirs.host,
		"+0.shards",
		...scope.slice(0, 12).match(/../g)!,
		`${BigInt(`0x${scope}`)}.intent`,
	);
	const decision = ticket.replace(/\.intent$/, ".commit");
	return {
		dirs,
		generation,
		attemptId,
		transaction,
		expected,
		decision,
		ticket,
		file: path.join(dirs.child, childName),
	};
}

function openHosted(f: ReopenTarget, mode: "read-only" | "read-write" = "read-write") {
	const target: HostedArtifactTarget = {
		host: openStore(f.dirs.host, mode),
		parent: openStore(f.dirs.parent, mode),
		witness: openStore(f.dirs.witness, mode),
		transcripts: openStore(f.dirs.owner, mode),
		sessionId,
		name: ownerName,
	};
	const owner: HostedArtifactAttemptTarget = { ...target, generation: f.generation, attemptId: f.attemptId };
	const input: HostedArtifactAcceptanceTarget = {
		owner,
		transcripts: openStore(f.dirs.child, mode),
		name: childName,
		transcriptId: childId,
	};
	return { target, input };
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

const inspect = (f: ReopenTarget, signal = new AbortController().signal) =>
	inspectHostedArtifactAcceptance(openHosted(f, "read-only").input, signal);

afterEach(() => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("hosted artifact acceptance", () => {
	it("records one host-side decision and resumes across fresh readers and later reservations", async () => {
		const f = await setup();
		const signal = new AbortController().signal;
		expect(fs.existsSync(f.ticket)).toBe(true);
		expect(await inspect(f, signal)).toEqual({ status: "unknown" });
		const writable = openHosted(f, "read-write");
		await record(writable.input, f.transaction, f.expected, signal);
		const stat = fs.lstatSync(f.decision);
		expect(stat.size).toBe(36);
		expect(stat.nlink).toBe(1);
		expect(stat.mode & 0o777).toBe(0o600);
		await expect(record(writable.input, f.transaction, f.expected, signal)).rejects.toThrow("already_exists");
		expect(fs.lstatSync(f.decision).ino).toBe(stat.ino);
		const accepted = { status: "accepted", transaction: f.transaction } as const;
		expect(await inspect(f, signal)).toEqual(accepted);
		// A hosted decision does not grant the older witness-only reader access.
		const { owner, transcripts, name, transcriptId } = openHosted(f, "read-only").input;
		expect(await inspectAcceptedArtifactGroup({ ...owner, transcripts, name, transcriptId })).toBeNull();
		expect(await reserveHostedArtifactIds(openHosted(f, "read-write").target, 2)).toBe(2);
		expect(await inspect(f, signal)).toEqual(accepted);
		const revoked = new AbortController();
		revoked.abort();
		expect(await inspect(f, revoked.signal)).toEqual({ status: "unknown" });
	});

	it("refuses mismatched authority, transaction, fingerprint, child identity and pre-revoked signal without writing", async () => {
		const f = await setup();
		const writable = openHosted(f, "read-write");
		const signal = new AbortController().signal;
		writable.target.transcripts.publishNoReplaceSync(childName, transcriptBytes(childId));
		writable.input.transcripts.publishNoReplaceSync(ownerName, transcriptBytes(sessionId));
		const overlapExpected = writable.target.transcripts.readExpected(childName)!.identity;
		const badChildExpected = writable.input.transcripts.readExpected(ownerName)!.identity;
		const revoked = new AbortController();
		revoked.abort();
		const refusals: Array<() => Promise<void>> = [
			() => record(writable.input, { ...f.transaction, group: crypto.randomUUID() }, f.expected, signal),
			() => record(writable.input, { ...f.transaction, start: f.transaction.start + 1 }, f.expected, signal),
			() => record(writable.input, { ...f.transaction, count: f.transaction.count + 1 }, f.expected, signal),
			() => record(writable.input, f.transaction, { ...f.expected, ino: f.expected.ino + 1n }, signal),
			() => record(writable.input, f.transaction, { ...f.expected, sha256: "0".repeat(64) }, signal),
			() => record(writable.input, f.transaction, f.expected, revoked.signal),
			() => record(openHosted(f, "read-only").input, f.transaction, f.expected, signal),
			() =>
				record(
					{ ...writable.input, transcripts: writable.target.transcripts },
					f.transaction,
					overlapExpected,
					signal,
				),
			() =>
				record(
					{ ...writable.input, owner: { ...writable.input.owner, transcripts: writable.input.transcripts } },
					f.transaction,
					f.expected,
					signal,
				),
			() =>
				record(
					{ ...writable.input, name: ownerName, transcriptId: sessionId },
					f.transaction,
					badChildExpected,
					signal,
				),
		];
		const before = await snapshot();
		for (const refuse of refusals) await expect(refuse()).rejects.toThrow();
		expect(fs.existsSync(f.decision)).toBe(false);
		expect(await snapshot()).toBe(before);
		await record(writable.input, f.transaction, f.expected, signal);
		expect(await inspect(f, signal)).toEqual({ status: "accepted", transaction: f.transaction });
	});

	it.serial("leaves no decision when the signal is revoked during a chunked transcript scan", async () => {
		const f = await setup(transcriptBytes(childId, "a".repeat(150000)));
		const writable = openHosted(f, "read-write");
		const controller = new AbortController();
		const proto = ManagedSessionDescendantStore.prototype;
		const read = proto.readRangeExpectedSync;
		let chunks = 0;
		vi.spyOn(proto, "readRangeExpectedSync").mockImplementation(function (
			this: ManagedSessionDescendantStore,
			...args: Parameters<typeof read>
		) {
			const result = read.apply(this, args);
			if (args[0] === childName && args[2] > 0 && ++chunks === 1) {
				queueMicrotask(() => controller.abort(new Error("grant expired")));
			}
			return result;
		});
		await expect(record(writable.input, f.transaction, f.expected, controller.signal)).rejects.toThrow(
			"grant expired",
		);
		expect(chunks).toBe(1);
		expect(fs.existsSync(f.decision)).toBe(false);
		expect(await inspect(f)).toEqual({ status: "unknown" });
	});

	it("refuses an intervening checkpoint advance across the scan", async () => {
		const f = await setup(transcriptBytes(childId, "b".repeat(150000)));
		const { input } = openHosted(f);
		const pending = record(input, f.transaction, f.expected, new AbortController().signal);
		expect(await reserveHostedArtifactIds(input.owner, 1)).toBe(2);
		await expect(pending).rejects.toThrow("artifact_host_changed");
		expect(fs.existsSync(f.decision)).toBe(false);
	});

	it.serial("refuses delivery on revocation after linking without withdrawing the decision", async () => {
		const f = await setup();
		const { input } = openHosted(f);
		const controller = new AbortController();
		const proto = ManagedSessionDescendantStore.prototype;
		const publish = proto.publishImmutableArtifact;
		vi.spyOn(proto, "publishImmutableArtifact").mockImplementationOnce(function (
			this: ManagedSessionDescendantStore,
			...args: Parameters<typeof publish>
		) {
			const result = publish.apply(this, args);
			controller.abort(new Error("grant expired"));
			return result;
		});
		await expect(record(input, f.transaction, f.expected, controller.signal)).rejects.toThrow("grant expired");
		expect(await inspect(f, controller.signal)).toEqual({ status: "unknown" });
		expect(await inspect(f)).toEqual({ status: "accepted", transaction: f.transaction });
	});

	for (const change of ["transcript replacement", "host counter mismatch", "ticket replacement"] as const) {
		it(`returns unknown after ${change}`, async () => {
			const f = await setup();
			await record(openHosted(f, "read-write").input, f.transaction, f.expected, new AbortController().signal);
			if (change !== "host counter mismatch") {
				const file = change === "ticket replacement" ? f.ticket : f.file;
				fs.copyFileSync(file, `${file}.next`, fs.constants.COPYFILE_EXCL);
				fs.chmodSync(`${file}.next`, 0o600);
				fs.renameSync(`${file}.next`, file);
			} else {
				const local = path.join(f.dirs.parent, "artifacts-v2", "control", "next-id");
				const witness = path.join(f.dirs.witness, "next-id");
				const past = [fs.readFileSync(local), fs.readFileSync(witness)];
				expect(await reserveHostedArtifactIds(openHosted(f, "read-write").target, 2)).toBe(2);
				fs.writeFileSync(local, past[0]!);
				fs.writeFileSync(witness, past[1]!);
			}
			expect(await inspect(f)).toEqual({ status: "unknown" });
		});
	}
});
