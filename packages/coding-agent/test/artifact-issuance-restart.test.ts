import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	issueArtifactSession,
	readArtifactSessionReceipt,
	resumeArtifactSession,
} from "../src/session/internal/artifact-issuance-receipt";
import { type ArtifactNamespaceBinding, openArtifactNamespace } from "../src/session/internal/artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];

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

function runChild(script: string, env: Record<string, string>) {
	return Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
		cwd: path.join(import.meta.dir, "../src/session/internal"),
		env: { ...process.env, ...env },
		timeout: 8000,
	});
}

function reserve(parent: ManagedSessionDescendantStore, binding: ArtifactNamespaceBinding, count = 1): number {
	const namespace = openArtifactNamespace(parent, binding);
	try {
		return namespace.reserve(count);
	} finally {
		namespace.close();
	}
}

async function treeDigest(root: string): Promise<string> {
	const digest = crypto.createHash("sha256");
	const walk = async (relative: string): Promise<void> => {
		const directory = relative ? path.join(root, relative) : root;
		for (const name of fs.readdirSync(directory).sort()) {
			const entry = relative ? `${relative}/${name}` : name;
			const target = path.join(root, entry);
			const stat = fs.lstatSync(target, { bigint: true });
			digest.update(entry).update("\0");
			digest.update(`${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}\0`);
			if (stat.isDirectory()) await walk(entry);
			else if (stat.isFile()) digest.update(await Bun.file(target).bytes());
		}
	};
	await walk("");
	return digest.digest("hex");
}

function crashDuringReceiptPublish(
	killAt: "before" | "after",
	localRoot: string,
	witnessRoot: string,
	sessionId: string,
) {
	return runChild(
		`
		import { issueArtifactSession } from "./artifact-issuance-receipt";
		import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
		const parent = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.LOCAL_ROOT), process.env.LOCAL_ROOT);
		const witness = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.WITNESS_ROOT), process.env.WITNESS_ROOT);
		const publish = witness.publishNoReplaceSync.bind(witness);
		witness.publishNoReplaceSync = (name, bytes, kind) => {
			if (name !== "artifact-issuance") return publish(name, bytes, kind);
			if (process.env.KILL_AT === "before") process.kill(process.pid, "SIGKILL");
			publish(name, bytes, kind);
			process.kill(process.pid, "SIGKILL");
		};
		try {
			await issueArtifactSession(parent, witness, process.env.SESSION_ID);
		} finally { parent.close(); witness.close(); }
		`,
		{ LOCAL_ROOT: localRoot, WITNESS_ROOT: witnessRoot, SESSION_ID: sessionId, KILL_AT: killAt },
	);
}

afterEach(() => {
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("artifact issuance receipt restart", () => {
	it("reopens a read-only receipt, rejects unauthorized reserve, and resumes writes explicitly", () => {
		const localRoot = temporaryRoot("artifact-issuance-local-");
		const witnessRoot = temporaryRoot("artifact-issuance-witness-");
		const sessionId = "restart_session-01";
		const child = runChild(
			`
			import { openArtifactNamespace } from "./artifact-namespace";
			import { issueArtifactSession } from "./artifact-issuance-receipt";
			import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";
			const parent = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.LOCAL_ROOT), process.env.LOCAL_ROOT);
			const witness = new ManagedSessionDescendantStore(managedDirectoryRoot(process.env.WITNESS_ROOT), process.env.WITNESS_ROOT);
			try {
				const binding = await issueArtifactSession(parent, witness, process.env.SESSION_ID);
				const namespace = openArtifactNamespace(parent, binding);
				try {
					if (namespace.reserve(2) !== 0) throw new Error("unexpected_start");
				} finally { namespace.close(); }
			} finally { parent.close(); witness.close(); }
			`,
			{ LOCAL_ROOT: localRoot, WITNESS_ROOT: witnessRoot, SESSION_ID: sessionId },
		);
		expect(child.exitCode).toBe(0);

		const readerParent = openStore(localRoot, true);
		const readerWitness = openStore(witnessRoot, true);
		const receipt = readArtifactSessionReceipt(readerParent, readerWitness, sessionId);
		const parent = openStore(localRoot);
		const witness = openStore(witnessRoot);
		expect(() => reserve(parent, receipt)).toThrow("artifact_namespace_witness_required");
		const resumed = resumeArtifactSession(parent, witness, sessionId);
		expect(reserve(parent, resumed)).toBe(2);
		expect(reserve(parent, resumed)).toBe(3);
	}, 15000);

	it("refuses reads, resume and reissue without changing files after a pre-receipt crash", async () => {
		const localRoot = temporaryRoot("artifact-issuance-local-");
		const witnessRoot = temporaryRoot("artifact-issuance-witness-");
		const sessionId = "restart_session-02";
		const child = crashDuringReceiptPublish("before", localRoot, witnessRoot, sessionId);
		expect(child.signalCode).toBe("SIGKILL");
		const localBefore = await treeDigest(localRoot);
		const witnessBefore = await treeDigest(witnessRoot);

		const readerParent = openStore(localRoot, true);
		const readerWitness = openStore(witnessRoot, true);
		expect(() => readArtifactSessionReceipt(readerParent, readerWitness, sessionId)).toThrow(
			"artifact_issuance_missing",
		);
		expect(await treeDigest(localRoot)).toBe(localBefore);
		expect(await treeDigest(witnessRoot)).toBe(witnessBefore);

		// Opening a writable owner can advance the native reaper cursor independently of issuance.
		const parent = openStore(localRoot);
		const witness = openStore(witnessRoot);
		const openedLocal = await treeDigest(localRoot);
		const openedWitness = await treeDigest(witnessRoot);
		expect(() => resumeArtifactSession(parent, witness, sessionId)).toThrow("artifact_issuance_missing");
		await expect(issueArtifactSession(parent, witness, sessionId)).rejects.toThrow("artifact_id_control_not_empty");
		expect(await treeDigest(localRoot)).toBe(openedLocal);
		expect(await treeDigest(witnessRoot)).toBe(openedWitness);
	}, 15000);

	it("allows only explicit resume after a post-receipt crash and preserves files on reissue", async () => {
		const localRoot = temporaryRoot("artifact-issuance-local-");
		const witnessRoot = temporaryRoot("artifact-issuance-witness-");
		const sessionId = "restart_session-03";
		const child = crashDuringReceiptPublish("after", localRoot, witnessRoot, sessionId);
		expect(child.signalCode).toBe("SIGKILL");
		const localBefore = await treeDigest(localRoot);
		const witnessBefore = await treeDigest(witnessRoot);

		const readerParent = openStore(localRoot, true);
		const readerWitness = openStore(witnessRoot, true);
		const receipt = readArtifactSessionReceipt(readerParent, readerWitness, sessionId);
		expect(await treeDigest(localRoot)).toBe(localBefore);
		expect(await treeDigest(witnessRoot)).toBe(witnessBefore);

		const parent = openStore(localRoot);
		const witness = openStore(witnessRoot);
		const openedLocal = await treeDigest(localRoot);
		const openedWitness = await treeDigest(witnessRoot);
		expect(() => reserve(parent, receipt)).toThrow("artifact_namespace_witness_required");
		await expect(issueArtifactSession(parent, witness, sessionId)).rejects.toThrow("artifact_id_control_not_empty");
		expect(await treeDigest(localRoot)).toBe(openedLocal);
		expect(await treeDigest(witnessRoot)).toBe(openedWitness);

		const resumed = resumeArtifactSession(parent, witness, sessionId);
		expect(reserve(parent, resumed)).toBe(0);
		expect(reserve(parent, resumed)).toBe(1);
	}, 15000);
});
