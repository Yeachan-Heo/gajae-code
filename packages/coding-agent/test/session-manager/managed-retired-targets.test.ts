import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import {
	bindManagedCandidateDigest,
	listManagedCandidates,
	type ManagedCandidate,
	type ManagedScope,
	ManagedSessionScopeTestHooks,
	resolveManagedScope,
	scopeDigest,
	stableOperationName,
} from "../../src/sdk/session-readonly/scope";
import {
	deleteManagedSessionCandidate,
	openManagedCandidateForWrite,
	prepareManagedSessionScopeForWrite,
} from "../../src/session/internal/managed-session-scope";

/**
 * Fixture design only. These tests intentionally stay in a temporary directory
 * owned by this file and never touch a real profile or workspace.
 */

interface Fixture {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly sessionsRoot: string;
	readonly scope: ManagedScope;
	readonly sessionId: string;
	readonly transcriptPath: string;
}

const temporaryRoots: string[] = [];

afterEach(() => {
	ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
	for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function transcript(id: string, cwd: string): string {
	return `${JSON.stringify({ type: "session", id, timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n${JSON.stringify({ type: "message", detail: "" })}\n`;
}

async function makeFixture(options: { artifacts?: boolean } = {}): Promise<Fixture> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "managed-retired-targets-"));
	temporaryRoots.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	const sessionsRoot = path.join(agentDir, "sessions");
	fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
	const resolved = resolveManagedScope({ cwd, agentDir, sessionsRoot });
	if (resolved.kind !== "resolved") throw new Error(resolved.message);
	const prepared = await prepareManagedSessionScopeForWrite(resolved.scope);
	if (prepared.kind !== "resolved") throw new Error(prepared.message);
	const sessionId = `managed-retired-targets-${crypto.randomUUID()}`;
	const transcriptPath = path.join(resolved.scope.directoryPath, `${sessionId}.jsonl`);
	fs.writeFileSync(transcriptPath, transcript(sessionId, cwd), { mode: 0o600 });
	if (options.artifacts) {
		const artifactsPath = transcriptPath.slice(0, -6);
		fs.mkdirSync(artifactsPath, { mode: 0o700 });
		fs.writeFileSync(path.join(artifactsPath, "payload.txt"), "payload", { mode: 0o600 });
	}
	return { root, cwd, agentDir, sessionsRoot, scope: resolved.scope, sessionId, transcriptPath };
}

function candidateFor(scope: ManagedScope, transcriptPath: string): ManagedCandidate {
	const listing = listManagedCandidates(scope);
	if (listing.kind !== "complete") throw new Error(listing.message);
	const listed = listing.owned.find(candidate => candidate.path === transcriptPath);
	const candidate = listed && bindManagedCandidateDigest(listed);
	if (!candidate) throw new Error("fixture candidate missing");
	return candidate;
}

function parentIdentity(transcriptPath: string): { dev: bigint; ino: bigint } {
	const stat = fs.lstatSync(path.dirname(transcriptPath), { bigint: true });
	return { dev: stat.dev, ino: stat.ino };
}

function approvalEvidenceFor(transcriptPath: string): Record<string, unknown> {
	const parent = parentIdentity(transcriptPath);
	const artifactsPath = transcriptPath.slice(0, -6);
	if (!fs.existsSync(artifactsPath)) {
		return {
			transcriptParentIdentity: { dev: String(parent.dev), ino: String(parent.ino) },
			artifacts: { kind: "absent" },
		};
	}
	const stat = fs.lstatSync(artifactsPath, { bigint: true });
	const snapshot = native.snapshotDirectoryTree(artifactsPath);
	if (!snapshot.ok || !snapshot.snapshot) throw new Error(`fixture snapshot failed: ${snapshot.code}`);
	return {
		transcriptParentIdentity: { dev: String(parent.dev), ino: String(parent.ino) },
		artifacts: {
			kind: "present",
			identity: {
				dev: String(stat.dev),
				ino: String(stat.ino),
				nlink: String(stat.nlink),
				size: Number(stat.size),
				mtimeNs: String(stat.mtimeNs),
				sha256: "",
			},
			tree: snapshot.snapshot,
		},
	};
}

function schema3TargetRecord(candidate: ManagedCandidate, approvalEvidence: unknown): Record<string, unknown> {
	return {
		path: candidate.path,
		sessionId: candidate.sessionId,
		cwd: candidate.cwd,
		provenance: candidate.provenance,
		identity: {
			canonicalPath: candidate.identity.canonicalPath,
			dev: String(candidate.identity.dev),
			ino: String(candidate.identity.ino),
			size: candidate.identity.size,
			mtimeMs: candidate.identity.mtimeMs,
			mtimeNs: String(candidate.identity.mtimeNs),
			sha256: candidate.identity.sha256,
		},
		managedDeleteApprovalEvidence: approvalEvidence,
	};
}

// This branch has no approval-bound schema-3 writer yet, so the fixture writes the
// tombstone record directly and exercises the read-only index against it.
function writeSchema3Tombstone(scope: ManagedScope, candidate: ManagedCandidate, approvalEvidence: unknown): string {
	const directory = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const pathname = path.join(directory, `${stableOperationName(candidate)}.json`);
	const record = {
		schemaVersion: 3,
		state: "retired",
		scope: scopeDigest(scope.platform, scope.canonicalCwd),
		targets: [schema3TargetRecord(candidate, approvalEvidence)],
	};
	fs.writeFileSync(pathname, JSON.stringify(record), { mode: 0o600 });
	return pathname;
}

function tombstonePathFor(scope: ManagedScope, transcriptPath: string): string | undefined {
	const directory = path.join(scope.directoryPath, ".gjc-managed-session-internal", "tombstones");
	for (const name of fs.readdirSync(directory)) {
		if (name.includes(".cleanup-") || !name.endsWith(".json")) continue;
		const pathname = path.join(directory, name);
		const record = JSON.parse(fs.readFileSync(pathname, "utf8")) as { targets?: Array<{ path?: string }> };
		if (record.targets?.some(target => target.path === transcriptPath)) return pathname;
	}
	return undefined;
}

function readTombstone(pathname: string): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(pathname, "utf8")) as Record<string, unknown>;
}

function stopBeforeVerifiedDeleteOnce(): void {
	let stopped = false;
	ManagedSessionScopeTestHooks.beforeVerifiedDelete = () => {
		if (stopped) return;
		stopped = true;
		throw new Error("fixture_stop_before_verified_delete");
	};
}

function restart(fixture: Fixture): ManagedScope {
	const resolved = resolveManagedScope({
		cwd: fixture.cwd,
		agentDir: fixture.agentDir,
		sessionsRoot: fixture.sessionsRoot,
	});
	if (resolved.kind !== "resolved") throw new Error(resolved.message);
	return resolved.scope;
}

describe("managed retired target read-only index", () => {
	it("hides an approved schema-3 target across restart, refuses its direct write, and leaves unrelated sessions usable", async () => {
		const fixture = await makeFixture({ artifacts: true });
		const candidate = candidateFor(fixture.scope, fixture.transcriptPath);
		const unrelatedPath = path.join(fixture.scope.directoryPath, `unrelated-${crypto.randomUUID()}.jsonl`);
		fs.writeFileSync(unrelatedPath, transcript("unrelated", fixture.cwd), { mode: 0o600 });
		writeSchema3Tombstone(fixture.scope, candidate, approvalEvidenceFor(fixture.transcriptPath));

		const restarted = restart(fixture);
		const listed = listManagedCandidates(restarted);
		if (listed.kind !== "complete") throw new Error(listed.message);
		expect(listed.owned.some(item => item.path === fixture.transcriptPath)).toBe(false);
		const unrelated = listed.owned.find(item => item.path === unrelatedPath);
		if (!unrelated) throw new Error("unrelated candidate missing");

		const refused = await openManagedCandidateForWrite(restarted, candidate);
		expect(refused).toMatchObject({ kind: "error", code: "migration_retired" });
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);

		const opened = await openManagedCandidateForWrite(restarted, unrelated);
		expect(opened).toMatchObject({ kind: "opened", path: unrelatedPath });
	});

	it("does not grant retirement authority to a schema-3 tombstone with malformed approval evidence", async () => {
		const fixture = await makeFixture();
		const candidate = candidateFor(fixture.scope, fixture.transcriptPath);
		writeSchema3Tombstone(fixture.scope, candidate, {
			transcriptParentIdentity: { dev: "0", ino: "0" },
			artifacts: {
				kind: "present",
				identity: { dev: "1", ino: "2", size: 1, mtimeNs: "3", sha256: "" },
				tree: {},
			},
		});

		const restarted = restart(fixture);
		const listed = listManagedCandidates(restarted);
		if (listed.kind !== "complete") throw new Error(listed.message);
		expect(listed.owned.some(item => item.path === fixture.transcriptPath)).toBe(true);

		const opened = await openManagedCandidateForWrite(restarted, candidate);
		expect(opened).toMatchObject({ kind: "opened", path: fixture.transcriptPath });
	});

	it("hides an approved schema-3 target whose artifacts are absent and refuses its direct write", async () => {
		const fixture = await makeFixture();
		const candidate = candidateFor(fixture.scope, fixture.transcriptPath);
		const evidence = approvalEvidenceFor(fixture.transcriptPath);
		expect(evidence.artifacts).toEqual({ kind: "absent" });
		writeSchema3Tombstone(fixture.scope, candidate, evidence);

		const restarted = restart(fixture);
		const listed = listManagedCandidates(restarted);
		if (listed.kind !== "complete") throw new Error(listed.message);
		expect(listed.owned.some(item => item.path === fixture.transcriptPath)).toBe(false);

		const refused = await openManagedCandidateForWrite(restarted, candidate);
		expect(refused).toMatchObject({ kind: "error", code: "migration_retired" });
		expect(fs.existsSync(fixture.transcriptPath)).toBe(true);
	});

	it("rejects schema-3 approval evidence with empty, whitespace, or non-canonical decimal parent dev/ino", async () => {
		const invalidParentIdentities = [
			{ dev: "", ino: "0" },
			{ dev: "0", ino: "" },
			{ dev: " ", ino: "0" },
			{ dev: "0", ino: " 0" },
			{ dev: "0 ", ino: "0" },
			{ dev: "+0", ino: "0" },
			{ dev: "00", ino: "0" },
			{ dev: "0x0", ino: "0" },
		];
		for (const transcriptParentIdentity of invalidParentIdentities) {
			const fixture = await makeFixture();
			const candidate = candidateFor(fixture.scope, fixture.transcriptPath);
			writeSchema3Tombstone(fixture.scope, candidate, {
				transcriptParentIdentity,
				artifacts: { kind: "absent" },
			});

			const restarted = restart(fixture);
			const listed = listManagedCandidates(restarted);
			if (listed.kind !== "complete") throw new Error(listed.message);
			expect(listed.owned.some(item => item.path === fixture.transcriptPath)).toBe(true);

			const opened = await openManagedCandidateForWrite(restarted, candidate);
			expect(opened).toMatchObject({ kind: "opened", path: fixture.transcriptPath });
		}
	});

	it("rejects schema-3 approval evidence whose canonical parent identity differs from the target transcript parent", async () => {
		const fixture = await makeFixture();
		const candidate = candidateFor(fixture.scope, fixture.transcriptPath);
		const otherParent = path.join(fixture.root, "other-parent");
		fs.mkdirSync(otherParent, { mode: 0o700 });
		const other = parentIdentity(path.join(otherParent, "transcript.jsonl"));
		writeSchema3Tombstone(fixture.scope, candidate, {
			transcriptParentIdentity: { dev: String(other.dev), ino: String(other.ino) },
			artifacts: { kind: "absent" },
		});

		const restarted = restart(fixture);
		const listed = listManagedCandidates(restarted);
		if (listed.kind !== "complete") throw new Error(listed.message);
		expect(listed.owned.some(item => item.path === fixture.transcriptPath)).toBe(true);

		const opened = await openManagedCandidateForWrite(restarted, candidate);
		expect(opened).toMatchObject({ kind: "opened", path: fixture.transcriptPath });
	});

	it("rejects schema-3 present-artifact evidence with malformed identity values", async () => {
		const mutations: Array<(identity: Record<string, unknown>) => void> = [
			identity => {
				identity.size = -1;
			},
			identity => {
				identity.dev = `0x${BigInt(String(identity.dev)).toString(16)}`;
			},
			identity => {
				identity.ino = `0x${BigInt(String(identity.ino)).toString(16)}`;
			},
			identity => {
				identity.mtimeNs = `0x${BigInt(String(identity.mtimeNs)).toString(16)}`;
			},
			identity => {
				identity.nlink = `0x${BigInt(String(identity.nlink)).toString(16)}`;
			},
		];
		for (const mutate of mutations) {
			const fixture = await makeFixture({ artifacts: true });
			const candidate = candidateFor(fixture.scope, fixture.transcriptPath);
			const evidence = approvalEvidenceFor(fixture.transcriptPath);
			const artifacts = evidence.artifacts as { identity: Record<string, unknown> };
			mutate(artifacts.identity);
			writeSchema3Tombstone(fixture.scope, candidate, evidence);

			const restarted = restart(fixture);
			const listed = listManagedCandidates(restarted);
			if (listed.kind !== "complete") throw new Error(listed.message);
			expect(listed.owned.some(item => item.path === fixture.transcriptPath)).toBe(true);

			const opened = await openManagedCandidateForWrite(restarted, candidate);
			expect(opened).toMatchObject({ kind: "opened", path: fixture.transcriptPath });
		}
	});

	it("keeps schema-2 tombstones retired in the read-only index", async () => {
		const fixture = await makeFixture();
		const candidate = candidateFor(fixture.scope, fixture.transcriptPath);
		stopBeforeVerifiedDeleteOnce();
		const interrupted = await deleteManagedSessionCandidate(fixture.scope, candidate);
		expect(interrupted.kind).toBe("error");
		ManagedSessionScopeTestHooks.beforeVerifiedDelete = undefined;
		const tombstone = tombstonePathFor(fixture.scope, fixture.transcriptPath);
		if (!tombstone) throw new Error("fixture tombstone missing");
		expect(readTombstone(tombstone).schemaVersion).toBe(2);

		const restarted = restart(fixture);
		const listed = listManagedCandidates(restarted);
		if (listed.kind !== "complete") throw new Error(listed.message);
		expect(listed.owned.some(item => item.path === fixture.transcriptPath)).toBe(false);
	});
});
