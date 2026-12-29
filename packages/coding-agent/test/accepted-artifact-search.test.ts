import { afterEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "../src/sdk/session-readonly/format";
import {
	type AcceptedArtifactSearchScope,
	searchAcceptedArtifacts,
} from "../src/session/internal/accepted-artifact-search";
import {
	type ArtifactAcceptanceTarget,
	recordPrivateArtifactAcceptance,
} from "../src/session/internal/artifact-acceptance";
import type { ArtifactGroupIdentity } from "../src/session/internal/artifact-group-record";
import { type ArtifactGroupBody, publishPrivateArtifactAttempt } from "../src/session/internal/artifact-group-store";
import { issueArtifactSession } from "../src/session/internal/artifact-issuance-receipt";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";

const sessionId = "artifact-owner";
const transcriptId = "child-session";
const name = "time_child-session.jsonl";
const stores: ManagedSessionDescendantStore[] = [];
const roots: string[] = [];

function open() {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "accepted-artifact-search-"));
	const root = managedDirectoryRoot(dir);
	const store = new ManagedSessionDescendantStore(root, dir, undefined, undefined, undefined, root, "read-write");
	roots.push(dir);
	stores.push(store);
	return store;
}

function transcriptBytes(id: string): Buffer {
	const lines = [
		{ type: "session", id, version: CURRENT_SESSION_VERSION, cwd: "/work", timestamp: "2026-06-01" },
		{
			type: "message",
			id: "999",
			parentId: null,
			timestamp: "2026-06-01",
			message: { role: "toolResult", artifactId: "0" },
		},
	];
	return Buffer.from(`${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
}

async function setup(slots: readonly (ArtifactGroupBody | null)[]) {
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
	return { target, transaction, expected, payload };
}

function scope(
	target: ArtifactAcceptanceTarget,
	transaction: ArtifactGroupIdentity,
	approvedIds: readonly number[],
	plainSecrets: readonly string[] = [],
	isCurrent: () => boolean = () => true,
): AcceptedArtifactSearchScope {
	return { target, transaction, approvedIds, plainSecrets, isCurrent };
}

const signal = () => new AbortController().signal;

function bodyPath(payloadPath: string, id: number): string {
	const hex = Math.floor(id / 64)
		.toString(16)
		.padStart(12, "0");
	return path.join(payloadPath, "+0.shards", ...hex.match(/../g)!, `${id}.body`);
}

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("accepted artifact search", () => {
	it.serial(
		"refuses committed evidence before a separate record, then searches approved ids",
		async () => {
			const { target, transaction, expected } = await setup([
				{ tool: "bash", bytes: Buffer.from("alpha needle omega") },
				{ tool: "read", bytes: Buffer.from("needle beta") },
			]);
			const ids = [transaction.start, transaction.start + 1];
			await expect(searchAcceptedArtifacts(scope(target, transaction, ids), "needle", signal())).rejects.toThrow(
				"artifact_search_refused",
			);
			await recordPrivateArtifactAcceptance(target, transaction, expected);
			const current = scope(target, transaction, ids);
			const fulltext = await searchAcceptedArtifacts(current, "needle", signal());
			expect(fulltext.kind).toBe("fulltext");
			expect(fulltext.hits.map(hit => hit.id).sort()).toEqual(ids.map(String).sort());
			expect(await searchAcceptedArtifacts(current, String(ids[0]), signal())).toEqual({
				kind: "exact",
				hits: [{ id: String(ids[0]), snippet: "alpha needle omega" }],
			});
			expect(await searchAcceptedArtifacts(current, `artifact://${ids[1]}`, signal())).toEqual({
				kind: "exact",
				hits: [{ id: String(ids[1]), snippet: "needle beta" }],
			});
		},
		20_000,
	);

	it.serial(
		"excludes empty slots, unapproved ids and other groups",
		async () => {
			const { target, transaction, expected } = await setup([
				{ tool: "bash", bytes: Buffer.from("shared approved") },
				null,
				{ tool: "bash", bytes: Buffer.from("shared unapproved") },
			]);
			const emptyId = transaction.start + 1;
			const unapprovedId = transaction.start + 2;
			const otherAttemptId = crypto.randomUUID();
			const other = publishPrivateArtifactAttempt(
				target.parent,
				target.witness,
				sessionId,
				target.generation,
				otherAttemptId,
				[{ tool: "bash", bytes: Buffer.from("shared other") }],
			);
			await recordPrivateArtifactAcceptance(target, transaction, expected);
			await recordPrivateArtifactAcceptance({ ...target, attemptId: otherAttemptId }, other, expected);
			const current = scope(target, transaction, [transaction.start, emptyId, other.start]);
			expect(await searchAcceptedArtifacts(current, "shared", signal())).toEqual({
				kind: "fulltext",
				hits: [{ id: String(transaction.start), snippet: "shared approved" }],
			});
			for (const id of [emptyId, unapprovedId, other.start]) {
				expect(await searchAcceptedArtifacts(current, String(id), signal())).toEqual({ kind: "exact", hits: [] });
			}
		},
		20_000,
	);

	it.serial(
		"keeps plain secrets unsearchable and masks snippets",
		async () => {
			const { target, transaction, expected } = await setup([
				{ tool: "bash", bytes: Buffer.from("alpha hunter2 omega") },
			]);
			await recordPrivateArtifactAcceptance(target, transaction, expected);
			const current = scope(target, transaction, [transaction.start], ["hunter2"]);
			expect(await searchAcceptedArtifacts(current, "hunter2", signal())).toEqual({ kind: "fulltext", hits: [] });
			const shown = await searchAcceptedArtifacts(current, "alpha", signal());
			expect(shown).toEqual({
				kind: "fulltext",
				hits: [{ id: String(transaction.start), snippet: "alpha [REDACTED] omega" }],
			});
			expect(JSON.stringify(shown)).not.toContain("hunter2");
			expect(await searchAcceptedArtifacts(current, `artifact://${transaction.start}`, signal())).toEqual({
				kind: "exact",
				hits: [{ id: String(transaction.start), snippet: "alpha [REDACTED] omega" }],
			});
		},
		20_000,
	);

	it.serial(
		"refuses searches after the artifact body or transcript changes",
		async () => {
			for (const change of ["body", "transcript"] as const) {
				const { target, transaction, expected, payload } = await setup([
					{ tool: "bash", bytes: Buffer.from("tamper needle") },
				]);
				await recordPrivateArtifactAcceptance(target, transaction, expected);
				const current = scope(target, transaction, [transaction.start]);
				expect((await searchAcceptedArtifacts(current, "needle", signal())).hits).toHaveLength(1);
				if (change === "body") {
					await Bun.write(bodyPath(payload.canonicalPath, transaction.start), Buffer.from("tamper changed"));
				} else {
					await Bun.write(
						path.join(target.transcripts.dir, name),
						Buffer.concat([
							transcriptBytes(transcriptId),
							Buffer.from('{"type":"header_patch","patch":{"title":"later"}}\n'),
						]),
					);
				}
				const failure = await searchAcceptedArtifacts(current, "needle", signal()).then(
					() => "",
					error => (error as Error).message,
				);
				expect(failure).toBe("artifact_search_refused");
			}
		},
		20_000,
	);

	it.serial(
		"enforces revocation and abort mid-search without leaking bodies or paths",
		async () => {
			const { target, transaction, expected, payload } = await setup([
				{ tool: "bash", bytes: Buffer.from(`needle ${"x".repeat(600)} raw-tail-marker`) },
			]);
			await recordPrivateArtifactAcceptance(target, transaction, expected);
			let current = true;
			const revoking = scope(target, transaction, [transaction.start], [], () => current);
			const shown = await searchAcceptedArtifacts(revoking, "needle", signal());
			expect(shown.kind).toBe("fulltext");
			expect(shown.hits.map(hit => hit.id)).toEqual([String(transaction.start)]);
			expect(shown.hits[0]!.snippet.length).toBeLessThanOrEqual(512);
			expect(shown.hits[0]!.snippet).not.toContain("raw-tail-marker");
			const serialized = JSON.stringify(shown);
			for (const dir of [target.parent.dir, target.witness.dir, target.transcripts.dir, payload.canonicalPath]) {
				expect(serialized).not.toContain(dir);
			}
			const revoked = searchAcceptedArtifacts(revoking, "needle", signal());
			await expect(searchAcceptedArtifacts(revoking, "needle", signal())).rejects.toThrow("artifact_search_busy");
			current = false;
			await expect(revoked).rejects.toThrow("artifact_search_scope_revoked");
			const controller = new AbortController();
			const reason = new Error("test-cancel");
			const pending = searchAcceptedArtifacts(
				scope(target, transaction, [transaction.start]),
				"needle",
				controller.signal,
			);
			controller.abort(reason);
			await expect(pending).rejects.toBe(reason);
		},
		20_000,
	);
});
