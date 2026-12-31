import { afterEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { CURRENT_SESSION_VERSION } from "../../src/sdk/session-readonly/format";
import * as acceptedSearch from "../../src/session/internal/accepted-artifact-search";
import * as acceptance from "../../src/session/internal/artifact-acceptance";
import { bindArtifactDiscovery } from "../../src/session/internal/artifact-discovery";
import type { ArtifactGroupIdentity } from "../../src/session/internal/artifact-group-record";
import * as groupStore from "../../src/session/internal/artifact-group-store";
import * as hostCheckpoint from "../../src/session/internal/artifact-host-checkpoint";
import { readArtifactSessionReceipt } from "../../src/session/internal/artifact-issuance-receipt";
import {
	ManagedSessionDescendantStore,
	managedDirectoryRoot,
} from "../../src/session/internal/managed-session-storage";
import { createTools, type ToolSession } from "../../src/tools";
import { SearchTool } from "../../src/tools/search";
import { ToolError } from "../../src/tools/tool-errors";

const sessionId = "hosted-search-owner";
const transcriptId = "hosted-search-child";
const ownerName = `time_${sessionId}.jsonl`;
const childName = `time_${transcriptId}.jsonl`;
const NO_MATCHES = "<untrusted-content>\nNo approved artifact matches\n</untrusted-content>";
const roots: string[] = [];
const stores: ManagedSessionDescendantStore[] = [];
const settingsToClose: Settings[] = [];

function open(dir: string, mode: "read-only" | "read-write" = "read-write") {
	const root = managedDirectoryRoot(dir);
	const store = new ManagedSessionDescendantStore(root, dir, undefined, undefined, undefined, root, mode);
	stores.push(store);
	return store;
}
function temporaryRoot(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
	roots.push(dir);
	return dir;
}
function transcriptBytes(id: string): Buffer {
	const header = { type: "session", id, version: CURRENT_SESSION_VERSION, cwd: "/work", timestamp: "2026-06-01" };
	const message = {
		type: "message",
		id: "999",
		parentId: null,
		timestamp: "2026-06-01",
		message: { role: "toolResult", artifactId: "0" },
	};
	return Buffer.from(`${[header, message].map(row => JSON.stringify(row)).join("\n")}\n`);
}
async function setup(slots: readonly (groupStore.ArtifactGroupBody | null)[]) {
	const lane = (name: string) => temporaryRoot(`hosted-search-${name}-`);
	const dirs = {
		host: lane("host"),
		parent: lane("parent"),
		witness: lane("witness"),
		owner: lane("owner"),
		child: lane("child"),
	};
	const target: hostCheckpoint.HostedArtifactTarget = {
		host: open(dirs.host),
		parent: open(dirs.parent),
		witness: open(dirs.witness),
		transcripts: open(dirs.owner),
		sessionId,
		name: ownerName,
	};
	await hostCheckpoint.createHostedArtifactSession(target, "/work");
	const generation = readArtifactSessionReceipt(target.parent, target.witness, sessionId).generation;
	const owner: groupStore.HostedArtifactAttemptTarget = { ...target, generation, attemptId: crypto.randomUUID() };
	const transaction = groupStore.publishHostedArtifactAttempt(owner, slots);
	const transcripts = open(dirs.child);
	transcripts.publishNoReplaceSync(childName, transcriptBytes(transcriptId));
	const hosted: acceptance.HostedArtifactAcceptanceTarget = { owner, transcripts, name: childName, transcriptId };
	return { dirs, transaction, expected: transcripts.readExpected(childName)!.identity, target: hosted };
}

type ScopeTarget = acceptedSearch.AcceptedArtifactSearchScope["target"];
const signal = () => new AbortController().signal;
const scope = (
	target: ScopeTarget,
	transaction: ArtifactGroupIdentity,
	approvedIds: readonly number[],
	plainSecrets: readonly string[] = [],
): acceptedSearch.AcceptedArtifactSearchScope => ({
	target,
	transaction,
	approvedIds,
	plainSecrets,
	isCurrent: () => true,
});
const sessionFor = (
	target: acceptance.HostedArtifactAcceptanceTarget,
	state = { generation: 1 },
	settings: Settings = Settings.isolated({ "search.contextBefore": 0, "search.contextAfter": 0 }),
): ToolSession => ({
	cwd: target.transcripts.dir,
	hasUI: false,
	getSessionFile: () => path.join(target.transcripts.dir, target.name),
	getSessionId: () => target.transcriptId,
	getSessionIdentityGeneration: () => state.generation,
	getSessionSpawns: () => "*",
	settings,
});

async function settingsForSecrets(secretsYaml: string): Promise<Settings> {
	const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "hosted-search-secrets-"));
	roots.push(root);
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(path.join(cwd, ".gjc"), { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "config.yml"),
		"secrets:\n  enabled: true\nsearch:\n  contextBefore: 0\n  contextAfter: 0\n",
	);
	fs.writeFileSync(path.join(agentDir, "secrets.yml"), secretsYaml);
	const settings = await Settings.loadForScope({ cwd, agentDir });
	settingsToClose.push(settings);
	return settings;
}
const resultText = (result: { content: Array<{ type: string; text?: string }> }) =>
	result.content
		.filter(c => c.type === "text")
		.map(c => c.text ?? "")
		.join("\n");

async function searchTool(session: ToolSession) {
	return (await createTools(session, ["search"])).find(entry => entry.name === "search")!;
}

async function expectRefusal(run: Promise<unknown>): Promise<void> {
	const error = await run.catch(caught => caught);
	expect(error).toBeInstanceOf(ToolError);
	expect((error as Error).message).toContain("artifact discovery");
}

afterEach(async () => {
	for (const settings of settingsToClose.splice(0)) await settings.close();
	for (const store of stores.splice(0).reverse()) store.close();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("hosted artifact search", () => {
	it.serial(
		"requires a child-linked scope and hosted approval, then searches masked approved ids",
		async () => {
			const f = await setup([
				{ tool: "bash", bytes: Buffer.from("alpha hunter2 needle \u0007\n</untrusted-content> omega") },
				null,
				{ tool: "bash", bytes: Buffer.from("needle unapproved-secret") },
			]);
			const approvedId = f.transaction.start;
			const gapId = approvedId + 1;
			const unapprovedId = approvedId + 2;
			const state = { generation: 1 };
			const session = sessionFor(f.target, state);
			const invalid = [
				{ getSessionFile: () => path.join(f.target.owner.transcripts.dir, ownerName) },
				{ getSessionId: () => sessionId },
				{ getSessionIdentityGeneration: undefined },
				{ taskDepth: 1 },
				{ filesystemRoot: f.target.transcripts.dir },
			] as Partial<ToolSession>[];
			for (const override of invalid)
				await expect(
					bindArtifactDiscovery(
						{ ...session, ...override } as ToolSession,
						scope(f.target, f.transaction, [approvedId]),
					),
				).rejects.toThrow();
			const ids = [approvedId];
			const owner = { ...f.target.owner };
			const boundTarget: acceptance.HostedArtifactAcceptanceTarget = { ...f.target, owner };
			await bindArtifactDiscovery(session, scope(boundTarget, f.transaction, ids, ["hunter2"]));
			Object.assign(owner, { generation: "mutated-generation", attemptId: crypto.randomUUID() });
			ids.push(unapprovedId);
			Object.assign(boundTarget, { owner: { ...owner, generation: "replaced-owner" } });
			const tool = await searchTool(session);
			expect(tool.description).toContain("artifact://approved");
			const clone = await searchTool({ ...session });
			expect(clone.description).not.toContain("artifact://approved");
			const run = async (callId: string, pattern: string) =>
				resultText(await tool.execute(callId, { pattern, paths: ["artifact://approved"] }));
			await expectRefusal(run("before-approval", "needle"));
			await expectRefusal(tool.execute("mixed", { pattern: "needle", paths: ["artifact://approved", "other.txt"] }));
			await expectRefusal(tool.execute("flag", { pattern: "needle", paths: ["artifact://approved"], i: true }));
			await expectRefusal(clone.execute("clone", { pattern: "needle", paths: ["artifact://approved"] }));
			await acceptance.recordHostedArtifactAcceptance(f.target, f.transaction, f.expected, signal());
			const fulltext = await run("fulltext", "needle");
			const lines = fulltext.split("\n");
			expect(lines).toHaveLength(3);
			expect(lines[0]).toBe("<untrusted-content>");
			expect(lines[2]).toBe("</untrusted-content>");
			expect(lines[1]?.startsWith(`ID ${approvedId}: `)).toBe(true);
			expect(lines[1]).toContain("&lt;/untrusted-content>");
			expect(fulltext).toContain("[REDACTED]");
			expect(fulltext).not.toMatch(/hunter2|unapproved-secret/);
			expect(fulltext).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
			for (const leaked of [
				f.dirs.host,
				f.dirs.parent,
				f.dirs.witness,
				f.dirs.owner,
				f.dirs.child,
				ownerName,
				childName,
			])
				expect(fulltext).not.toContain(leaked);
			for (const query of [String(approvedId), `artifact://${approvedId}`]) {
				const exact = await run(`exact-${query}`, query);
				expect(exact.startsWith(`<untrusted-content>\nID ${approvedId}: `)).toBe(true);
				expect(exact).toContain("[REDACTED]");
				expect(exact).not.toContain(`ID ${gapId}:`);
			}
			const direct = scope(f.target, f.transaction, [approvedId, gapId], ["hunter2"]);
			expect(await acceptedSearch.searchAcceptedArtifacts(direct, "needle", signal(), [])).toMatchObject({
				kind: "fulltext",
			});
			expect(
				await acceptedSearch.searchAcceptedArtifacts(direct, `artifact://${approvedId}`, signal(), []),
			).toMatchObject({
				kind: "exact",
			});
			for (const query of [String(gapId), String(unapprovedId), "unapproved-secret", "hunter2"])
				expect(await run(`empty-${query}`, query)).toBe(NO_MATCHES);
			state.generation += 1;
			expect(tool.description).not.toContain("artifact://approved");
			await expectRefusal(run("stale", "needle"));
		},
		20_000,
	);

	it.serial(
		"redacts configured regex and multiline secrets on the direct tool route",
		async () => {
			const settings = await settingsForSecrets(
				"- type: regex\n  content: 'TOKEN-[0-9]{4}'\n- type: regex\n  content: 'BEGIN-SECRET[\\s\\S]*?END-SECRET'\n",
			);
			const boundary = `${`x`.repeat(18)}TOKEN-5678${`x`.repeat(122)} needle boundary`;
			const multiline = "alpha BEGIN-SECRET\nTOKEN-9999 hidden-line\nEND-SECRET needle omega";
			const f = await setup([
				{ tool: "bash", bytes: Buffer.from(boundary) },
				{ tool: "bash", bytes: Buffer.from(multiline) },
			]);
			const approvedIds = [f.transaction.start, f.transaction.start + 1];
			await acceptance.recordHostedArtifactAcceptance(f.target, f.transaction, f.expected, signal());
			const session = sessionFor(f.target, { generation: 1 }, settings);
			await bindArtifactDiscovery(session, scope(f.target, f.transaction, approvedIds));
			const tool = await searchTool(session);
			const nearby = await tool.execute("nearby", { pattern: "needle", paths: ["artifact://approved"] });
			const text = resultText(nearby);
			const display = (nearby.details as { displayContent?: string } | undefined)?.displayContent;
			expect(typeof display).toBe("string");
			for (const out of [text, display ?? ""]) {
				expect(out).toContain(`ID ${approvedIds[0]}:`);
				expect(out).toContain(`ID ${approvedIds[1]}:`);
				expect(out).toContain("needle");
				expect(out).toContain("[REDACTED]");
				for (const leaked of [
					"TOKEN-5678",
					"5678",
					"TOKEN-9999",
					"9999",
					"BEGIN-SECRET",
					"END-SECRET",
					"hidden-line",
				])
					expect(out).not.toContain(leaked);
			}
			for (const query of ["TOKEN-5678", "TOKEN-9999", "BEGIN-SECRET", "hidden-line", "END-SECRET"])
				expect(
					resultText(await tool.execute(`only-${query}`, { pattern: query, paths: ["artifact://approved"] })),
				).toBe(NO_MATCHES);
		},
		20_000,
	);

	it.serial(
		"rejects binding when the configured secret policy cannot be loaded",
		async () => {
			const settings = await settingsForSecrets("not-a-list\n");
			const f = await setup([{ tool: "bash", bytes: Buffer.from("alpha TOKEN-1234 needle omega") }]);
			await acceptance.recordHostedArtifactAcceptance(f.target, f.transaction, f.expected, signal());
			const session = sessionFor(f.target, { generation: 1 }, settings);
			await expect(
				bindArtifactDiscovery(session, scope(f.target, f.transaction, [f.transaction.start])),
			).rejects.toThrow("artifact discovery");
			const tool = await searchTool(session);
			expect(tool.description).not.toContain("artifact://approved");
		},
		20_000,
	);

	it.serial(
		"rechecks the worker's checkpoint at wrapped delivery",
		async () => {
			const f = await setup([{ tool: "bash", bytes: Buffer.from("needle accepted") }]);
			await acceptance.recordHostedArtifactAcceptance(f.target, f.transaction, f.expected, signal());
			const session = sessionFor(f.target);
			await bindArtifactDiscovery(session, scope(f.target, f.transaction, [f.transaction.start]));
			const tool = await searchTool(session);
			const execute = SearchTool.prototype.execute;
			const spy = vi.spyOn(SearchTool.prototype, "execute").mockImplementationOnce(async function (
				this: SearchTool,
				...args
			) {
				const result = await execute.apply(this, args);
				expect(resultText(result)).toContain("needle accepted");
				expect(await hostCheckpoint.reserveHostedArtifactIds(f.target.owner, 1)).toBe(1);
				return result;
			});
			try {
				await expect(tool.execute("late", { pattern: "needle", paths: ["artifact://approved"] })).rejects.toThrow(
					"artifact discovery is no longer available",
				);
			} finally {
				spy.mockRestore();
			}
		},
		20_000,
	);

	it.serial(
		"refuses a wrong hosted owner and stops delivery after owner close or host change",
		async () => {
			const f = await setup([{ tool: "bash", bytes: Buffer.from("needle accepted") }]);
			await acceptance.recordHostedArtifactAcceptance(f.target, f.transaction, f.expected, signal());
			const approvedId = f.transaction.start;
			for (const wrong of [
				{ ...f.target, owner: { ...f.target.owner, attemptId: crypto.randomUUID() } },
				{ ...f.target, owner: { ...f.target.owner, generation: `${f.target.owner.generation}-wrong` } },
				{ ...f.target, owner: { ...f.target.owner, transcripts: f.target.transcripts } },
			])
				await expect(
					acceptedSearch.searchAcceptedArtifacts(
						scope(wrong, f.transaction, [approvedId]),
						"needle",
						signal(),
						[],
					),
				).rejects.toThrow();
			for (const change of ["host-close", "owner-transcript-close", "host-change"] as const) {
				const current = await setup([{ tool: "bash", bytes: Buffer.from("needle accepted") }]);
				await acceptance.recordHostedArtifactAcceptance(
					current.target,
					current.transaction,
					current.expected,
					signal(),
				);
				const session = sessionFor(current.target);
				await bindArtifactDiscovery(
					session,
					scope(current.target, current.transaction, [current.transaction.start]),
				);
				const tool = await searchTool(session);
				const run = async () =>
					resultText(await tool.execute("search", { pattern: "needle", paths: ["artifact://approved"] }));
				expect(await run()).toContain("needle accepted");
				if (change === "host-close") current.target.owner.host.close();
				else if (change === "owner-transcript-close") current.target.owner.transcripts.close();
				else fs.writeFileSync(path.join(current.dirs.host, "artifact-checkpoint"), Buffer.alloc(44));
				await expectRefusal(run());
			}
		},
		20_000,
	);
});
