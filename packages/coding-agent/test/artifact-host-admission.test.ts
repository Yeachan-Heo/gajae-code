import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type ArtifactHostCheckpoint,
	inspectManagedArtifactAdmission,
} from "../src/session/internal/artifact-host-admission";
import { issueArtifactSession, readArtifactSessionReceipt } from "../src/session/internal/artifact-issuance-receipt";
import { openArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { fingerprintArtifactTranscript } from "../src/session/internal/artifact-transcript-inventory";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const sessionId = "admission-01";
const name = "time_admission-01.jsonl";
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function treeDigest(...dirs: string[]): Promise<string> {
	const hash = crypto.createHash("sha256");
	async function walk(file: string) {
		const stat = fs.lstatSync(file, { bigint: true });
		hash.update(
			`${file}:${stat.dev}:${stat.ino}:${stat.mode}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\0`,
		);
		if (stat.isDirectory()) {
			for (const child of fs.readdirSync(file).sort()) await walk(path.join(file, child));
		} else if (stat.isFile()) hash.update(await Bun.file(file).bytes());
	}
	for (const root of dirs) await walk(root);
	return hash.digest("hex");
}

async function issue(count = 2, headerId = sessionId) {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "artifact-admission-"));
	roots.push(root);
	function open(key: string) {
		const dir = path.join(root, key);
		fs.mkdirSync(dir, { mode: 0o700 });
		return new ManagedSessionDescendantStore(managedDirectoryRoot(dir), dir);
	}
	const owner = open("owner");
	const proof = open("proof");
	const files = open("files");
	try {
		const binding = await issueArtifactSession(owner, proof, sessionId);
		const local = path.join(binding.control.canonicalPath, "next-id");
		const witness = path.join(proof.dir, "next-id");
		const past = { local: await Bun.file(local).bytes(), witness: await Bun.file(witness).bytes() };
		const namespace = openArtifactNamespace(owner, binding);
		try {
			expect(namespace.reserve(count)).toBe(0);
		} finally {
			namespace.close();
		}
		const header = { type: "session", id: headerId, version: 5, cwd: "/work", timestamp: "2026-06-01" };
		files.publishNoReplaceSync(name, Buffer.from(`${JSON.stringify(header)}\n`));
		const candidate = {
			sessionId,
			name,
			parent: owner.subtreeRootAuthority,
			witness: proof.subtreeRootAuthority,
			transcripts: files.subtreeRootAuthority,
		};
		const checkpoint: ArtifactHostCheckpoint = {
			...candidate,
			generation: binding.generation,
			nextId: BigInt(count),
			transcript: await fingerprintArtifactTranscript(files, name, headerId),
		};
		return {
			root,
			candidate,
			checkpoint,
			past,
			local,
			witness,
			file: path.join(files.dir, name),
			receipt: path.join(proof.dir, "artifact-issuance"),
		};
	} finally {
		files.close();
		proof.close();
		owner.close();
	}
}

describe.skipIf(process.platform !== "linux")("managed artifact host admission", () => {
	it("admits only the host's current generation for the same session ID without mutating either tree", async () => {
		const older = await issue(1);
		const { root, candidate, checkpoint } = await issue();
		const lookup = (id: string) => (id === sessionId ? checkpoint : undefined);
		const before = await treeDigest(older.root, root);
		expect(await inspectManagedArtifactAdmission(candidate, lookup)).toBe("verified");
		expect(await inspectManagedArtifactAdmission(older.candidate, lookup)).toBe("unknown");
		for (const changed of [
			{ name: "elsewhere.jsonl" },
			{ sessionId: "other" },
			{ parent: older.candidate.parent },
			{ witness: older.candidate.witness },
			{ transcripts: older.candidate.transcripts },
		]) {
			expect(await inspectManagedArtifactAdmission({ ...candidate, ...changed }, lookup)).toBe("unknown");
		}
		for (const changed of [
			{ generation: older.checkpoint.generation },
			{ nextId: 1n },
			{ nextId: 3n },
			{ transcript: { ...checkpoint.transcript, sha256: "0".repeat(64) } },
		]) {
			expect(await inspectManagedArtifactAdmission(candidate, () => ({ ...checkpoint, ...changed }))).toBe(
				"unknown",
			);
		}
		const mixed = { ...checkpoint, witness: older.candidate.witness };
		expect(await inspectManagedArtifactAdmission(mixed, () => mixed)).toBe("unknown");
		expect(await treeDigest(older.root, root)).toBe(before);
	});

	it("rejects host loss and in-place changes across the asynchronous transcript scan", async () => {
		const { root, candidate, checkpoint } = await issue();
		const before = await treeDigest(root);
		expect(await inspectManagedArtifactAdmission(candidate, () => undefined)).toBe("unknown");
		expect(
			await inspectManagedArtifactAdmission(candidate, () => {
				throw new Error("offline");
			}),
		).toBe("unknown");
		let available = true;
		const pending = inspectManagedArtifactAdmission(candidate, () => (available ? checkpoint : undefined));
		available = false;
		expect(await pending).toBe("unknown");
		const mapping = structuredClone(checkpoint);
		const result = inspectManagedArtifactAdmission(candidate, () => mapping);
		mapping.transcript.sha256 = "1".repeat(64);
		expect(await result).toBe("unknown");
		expect(await treeDigest(root)).toBe(before);
	});

	it("checks the header ID even if the host and candidate agree on a different owner", async () => {
		const { checkpoint, candidate } = await issue(2, "other");
		expect(await inspectManagedArtifactAdmission(candidate, () => checkpoint)).toBe("unknown");
	});

	it("rejects missing evidence without creating a replacement", async () => {
		for (const key of ["file", "receipt", "local", "witness"] as const) {
			const fixture = await issue();
			fs.unlinkSync(fixture[key]);
			const before = await treeDigest(fixture.root);
			expect(await inspectManagedArtifactAdmission(fixture.candidate, () => fixture.checkpoint)).toBe("unknown");
			expect(await treeDigest(fixture.root)).toBe(before);
		}
	});

	it("rejects byte-identical transcript republication during the final host lookup and on reopen", async () => {
		const { candidate, checkpoint, file, root } = await issue();
		fs.copyFileSync(file, `${file}.copy`);
		let calls = 0;
		const lookup = () => {
			if (++calls === 2) fs.renameSync(`${file}.copy`, file);
			return checkpoint;
		};
		expect(await inspectManagedArtifactAdmission(candidate, lookup)).toBe("unknown");
		expect(fs.lstatSync(file, { bigint: true }).ino).not.toBe(checkpoint.transcript.ino);
		const before = await treeDigest(root);
		expect(await inspectManagedArtifactAdmission(candidate, () => checkpoint)).toBe("unknown");
		expect(await treeDigest(root)).toBe(before);
	});

	it("refuses one-sided rollback and a mutually valid pair of stale counters", async () => {
		for (const restored of ["local", "witness", "both"]) {
			const { root, candidate, checkpoint, local, witness, past } = await issue();
			if (restored !== "witness") await Bun.write(local, past.local);
			if (restored !== "local") await Bun.write(witness, past.witness);
			const before = await treeDigest(root);
			if (restored === "both") {
				const a = candidate.parent;
				const b = candidate.witness;
				const owner = new ManagedSessionDescendantStore(
					a,
					a.canonicalPath,
					undefined,
					undefined,
					undefined,
					a,
					"read-only",
				);
				const proof = new ManagedSessionDescendantStore(
					b,
					b.canonicalPath,
					undefined,
					undefined,
					undefined,
					b,
					"read-only",
				);
				try {
					expect(readArtifactSessionReceipt(owner, proof, sessionId).generation).toBe(checkpoint.generation);
				} finally {
					proof.close();
					owner.close();
				}
			}
			expect(await inspectManagedArtifactAdmission(candidate, () => checkpoint)).toBe("unknown");
			expect(await treeDigest(root)).toBe(before);
		}
	});
});
