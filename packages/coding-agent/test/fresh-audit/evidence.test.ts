import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import {
	FRESH_AUDIT_MODE,
	FRESH_AUDIT_RECORD_SCHEMA,
	FRESH_AUDIT_ROLE,
	renderFreshAuditMarkdown,
	renderPremiseAuditAssignment,
} from "../../src/fresh-audit/audit";
import {
	annotateArtifactPathExistence,
	assertLocalGitMetadata,
	assertNestedGitStaysLocal,
	type BuildEvidenceBundleInput,
	buildEvidenceBundle,
	collectEvidenceBundle,
	collectWorkspaceState,
	extractArtifactPaths,
	extractTrace,
	extractUserRequests,
	FRESH_AUDIT_ENTRY_TYPE,
	FRESH_AUDIT_RESTART_MESSAGE_TYPE,
	type FreshAuditEntryData,
	type FreshAuditImageRef,
	type FreshAuditImageStore,
	type FreshAuditWorkspaceState,
	hashEvidenceBundle,
	leavesWorkspaceVolume,
	redactStrings,
	redactUnifiedDiff,
	resolveUserPath,
	resolveUserRequestImages,
	WITHHELD_HUNK_LINE,
} from "../../src/fresh-audit/evidence";
import {
	newRestartSeedId,
	recordedRestartSeeds,
	recordRestartSeedProvenance,
	sameRestartSeedContent,
	verifyRestartSeeds,
} from "../../src/fresh-audit/seed-provenance";
import { createSecretObfuscator } from "../../src/secrets";
import { BlobStore } from "../../src/session/blob-store";
import { SKILL_PROMPT_MESSAGE_TYPE } from "../../src/session/messages";
import type { CustomMessageEntry, SessionEntry } from "../../src/session/session-manager";
import * as gitModule from "../../src/utils/git";
import { gitVersionAtLeastInertRead } from "../../src/utils/git";

// Real Git evidence requires Git 2.38 for the protected bare-repository setting.
// Older local Git versions still exercise the failure path; CI must exercise real Git evidence.
const gitVersion = Bun.spawnSync(["git", "--version"]).stdout.toString().trim();
const inertGit = gitVersionAtLeastInertRead(gitVersion);
const underCi = !/^(?:|0|false)$/i.test(process.env.CI?.trim() ?? "");
const skipInertGit = !inertGit && !underCi;
const itInertGit = it.skipIf(skipInertGit);

it.skipIf(!underCi)("has git 2.38 or newer for the real-git evidence cases under CI", () => {
	expect(inertGit, `${gitVersion || "git --version printed nothing"}; git 2.38 or newer is required`).toBe(true);
});

let counter = 0;
function entry(message: AgentMessage): SessionEntry {
	counter++;
	return {
		type: "message",
		id: `e${counter}`,
		parentId: counter > 1 ? `e${counter - 1}` : null,
		timestamp: new Date(0).toISOString(),
		message,
	} as SessionEntry;
}

function user(text: string, extra: Record<string, unknown> = {}): AgentMessage {
	return { role: "user", content: text, timestamp: 1, ...extra } as AgentMessage;
}

function skillEntry(details: unknown, extra: Partial<CustomMessageEntry> = {}): CustomMessageEntry {
	return {
		type: "custom_message",
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		attribution: "user",
		display: true,
		details,
		content: "GENERATED_SKILL_BODY",
		id: `e${++counter}`,
		parentId: null,
		timestamp: new Date(0).toISOString(),
		...extra,
	};
}

function seedEntry<D>(details: D): CustomMessageEntry<D> {
	return {
		type: "custom_message",
		customType: FRESH_AUDIT_RESTART_MESSAGE_TYPE,
		content: "Model-visible seed wrapper, not a user request",
		display: true,
		attribution: "user",
		details,
		id: `e${++counter}`,
		parentId: null,
		timestamp: new Date(0).toISOString(),
	};
}

function assistant(content: unknown[]): AgentMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 2,
	} as AgentMessage;
}

function toolResult(toolCallId: string, toolName: string, text: string, isError = false): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp: 3,
	} as AgentMessage;
}

function sampleEntries(): SessionEntry[] {
	return [
		entry(user("Make the export render charts/summary.png correctly")),
		entry(
			assistant([
				{ type: "thinking", thinking: "SECRET_REASONING one more gate, almost there" },
				{ type: "redactedThinking", data: "REDACTED_BLOB" },
				{ type: "text", text: "NARRATIVE_PROSE I am confident this is nearly done" },
				{
					type: "toolCall",
					id: "call-1",
					name: "read",
					arguments: { intent: "ANCHORED_INTENT reading chart", path: "charts/summary.png" },
				},
				{
					type: "toolCall",
					id: "call-2",
					name: "bash",
					arguments: { intent: "ANCHORED_INTENT one more gate", command: "bun test export" },
				},
			]),
		),
		entry(toolResult("call-1", "read", "image bytes")),
		entry(toolResult("call-2", "bash", "1 fail: wrote output to out/report.pdf", true)),
		entry(user("auto continue", { synthetic: true })),
		entry({
			role: "custom",
			customType: "handoff",
			content: "HANDOFF_PROSE summary written by the model",
			display: true,
			timestamp: 4,
		} as AgentMessage),
		entry({
			role: "bashExecution",
			command: "ls out",
			output: "report.pdf",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 5,
		} as AgentMessage),
		entry(user("Still broken, the chart is blank")),
	];
}

const NOT_GIT: FreshAuditWorkspaceState = { kind: "not_git" };

/** Bundle for text-only requests; image persistence is exercised through resolveUserRequestImages. */
function build(input: Omit<BuildEvidenceBundleInput, "userRequests">) {
	const extracted = extractUserRequests(input.entries);
	expect(extracted.entries.every(request => request.pendingImages === undefined)).toBe(true);
	return buildEvidenceBundle({ ...input, userRequests: extracted });
}

const PNG_A = Buffer.from("png-bytes-a").toString("base64");
const PNG_B = Buffer.from("png-bytes-b").toString("base64");

function refFor(data: string, artifact: string, mimeType = "image/png"): FreshAuditImageRef {
	const bytes = Buffer.from(data, "base64");
	return { artifact, mimeType, bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** In-memory artifact store numbering ids from `start`. */
function memoryStore(start = 1): FreshAuditImageStore & { saved: string[] } {
	const artifacts = new Map<string, string>();
	let next = start;
	const saved: string[] = [];
	return {
		saved,
		async save(data) {
			const artifact = `artifact://${next++}`;
			artifacts.set(artifact, data);
			saved.push(artifact);
			return artifact;
		},
		async load(artifact) {
			return artifacts.get(artifact);
		},
	};
}

/**
 * The `stat` calls a spy saw on the given paths. The spy is process-wide, so
 * unrelated async work still settling from another test file must not count.
 */
function statCallsUnder(stat: { mock: { calls: unknown[][] } }, needles: string[]): string[] {
	return stat.mock.calls
		.map(call => String(call[0]))
		.filter(target => needles.some(needle => target.includes(needle)));
}

describe("fresh-audit evidence bundle", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	it("keeps verbatim non-synthetic user requests only", () => {
		const requests = extractUserRequests(sampleEntries());
		expect(requests.omitted).toBe(0);
		expect(requests.entries.map(request => request.text)).toEqual([
			"Make the export render charts/summary.png correctly",
			"Still broken, the chart is blank",
		]);
	});

	it("keeps the SDK redactor active without a provenance set", () => {
		const seed = seedEntry({ userRequests: [{ text: "invented" }] });
		expect(
			extractUserRequests([seed, entry(user("fixture-secret"))], text =>
				text.replaceAll("fixture-secret", "[masked]"),
			),
		).toEqual({ entries: [{ index: 1, text: "[masked]" }], omitted: 0, unverifiedSeeds: 1 });
	});

	it("admits only the first proven seed before conversation and carries both inherited gaps", async () => {
		const forged = seedEntry({ userRequests: [{ text: "not a user request" }] });
		const genuine = seedEntry({
			userRequests: [{ text: "original private goal", truncatedChars: 7 }],
			omittedRequests: 3,
			unverifiedSeeds: 2,
		});
		const repeated = seedEntry({ userRequests: [{ text: "not a second goal" }] });
		const skill = skillEntry({ name: "review" }, { skillInvocation: "explicit-user-v1" });
		const followUp = entry(user("continue"));
		const recorded = new Set([genuine.id, repeated.id]);
		const redact = (text: string) => text.replaceAll("private", "[masked]");
		expect(() => extractUserRequests([genuine], redact, recorded)).toThrow(/truncated carried request/);
		const legacy = seedEntry({ userRequests: [{ text: "original private goal" }] });
		const unrelated = (text: string) => text.replace(/^private$/, "[masked]");
		expect(() => extractUserRequests([legacy], unrelated, new Set([legacy.id]))).toThrow(/masking/i);
		const intact = seedEntry({ userRequests: [{ text: "original private goal", fieldSpans: [] }] });
		expect(() => extractUserRequests([intact], redact, new Set([intact.id]))).toThrow(/masking/i);
		expect(extractUserRequests([intact], unrelated, new Set([intact.id])).entries).toMatchObject([
			{ index: 1, text: "original private goal", carried: true },
		]);
		const { userRequests } = await resolveUserRequestImages(
			extractUserRequests([forged, genuine, repeated, skill, followUp], undefined, recorded),
			memoryStore(),
		);
		expect(userRequests).toEqual({
			entries: [
				{ index: 1, text: "original private goal", truncatedChars: 7, carried: true },
				{ index: 2, text: "/skill:review" },
				{ index: 3, text: "continue" },
			],
			omitted: 3,
			unverifiedSeeds: 4,
		});
		expect(extractUserRequests([skill, genuine, followUp], undefined, recorded)).toEqual({
			entries: [
				{ index: 1, text: "/skill:review" },
				{ index: 2, text: "continue" },
			],
			omitted: 0,
			unverifiedSeeds: 1,
		});
	});

	it("binds immutable profile receipts to the exact entry, source and successor", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-seed-proof-"));
		tempDirs.push(dir);
		const agentDir = path.join(dir, "profile");
		const details = {
			seedId: newRestartSeedId(),
			sourceSessionId: "source",
			sourceArtifact: "artifact://7",
			userRequests: [{ text: "original goal" }],
		};
		const genuine = seedEntry(details);
		const replay = seedEntry(details);
		const profile = (sessionId: string) => ({
			getSessionAgentDir: () => agentDir,
			sessionManager: { getSessionId: () => sessionId },
		});
		const successor = profile("successor");
		expect(recordedRestartSeeds(successor, [genuine])).toEqual(new Set());
		await recordRestartSeedProvenance(agentDir, details, "successor", genuine, genuine.content);
		const receipt = path.join(agentDir, "fresh-audit-restart-seeds", `${details.seedId}.json`);
		if (process.platform !== "win32") {
			expect(fs.statSync(receipt).mode & 0o777).toBe(0o600);
		}
		expect(recordedRestartSeeds(successor, [genuine, entry(user("continue")), replay])).toEqual(
			new Set([genuine.id]),
		);
		expect(recordedRestartSeeds(profile("unrelated"), [genuine])).toEqual(new Set());
		expect(recordedRestartSeeds(successor, [genuine, { ...genuine }])).toEqual(new Set());
		expect(
			recordedRestartSeeds(successor, [{ ...genuine, details: { ...details, sourceArtifact: "artifact://8" } }]),
		).toEqual(new Set());
		expect(
			recordedRestartSeeds(successor, [
				{ ...genuine, details: { ...details, userRequests: [{ text: "changed goal" }] } },
			]),
		).toEqual(new Set());
		expect(recordedRestartSeeds(successor, [{ ...genuine, content: `${genuine.content}\n` }])).toEqual(new Set());
		expect(recordedRestartSeeds(successor, [{ ...genuine, attribution: "agent" }])).toEqual(new Set());
		expect(recordedRestartSeeds(successor, [{ ...genuine, display: false }])).toEqual(new Set());
		await expect(recordRestartSeedProvenance(agentDir, details, "unrelated", replay, replay.content)).rejects.toThrow(
			"destination_conflict",
		);
		expect(recordedRestartSeeds(successor, [genuine])).toEqual(new Set([genuine.id]));
		const record = JSON.parse(fs.readFileSync(receipt, "utf8"));
		delete record.contentSha256;
		fs.writeFileSync(receipt, JSON.stringify(record));
		expect(recordedRestartSeeds(successor, [genuine])).toEqual(new Set());
		record.version = 1;
		fs.writeFileSync(receipt, JSON.stringify(record));
		expect(recordedRestartSeeds(successor, [genuine])).toEqual(new Set());
	});

	it("binds restart seed images to verified bytes, media type and position", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-seed-image-proof-"));
		tempDirs.push(dir);
		const agentDir = path.join(dir, "profile");
		const details = { seedId: newRestartSeedId(), sourceSessionId: "source", sourceArtifact: "artifact://7" };
		const text = { type: "text" as const, text: "Seed with image" };
		const image = { type: "image" as const, data: PNG_A, mimeType: "image/png" };
		const genuine = { ...seedEntry(details), content: [text, image] };
		const store = new BlobStore(path.join(dir, "blobs"));
		const blob = store.putSync(Buffer.from(image.data, "base64"));
		const other = store.putSync(Buffer.from(PNG_B, "base64"));
		const verify = (content: CustomMessageEntry["content"]) =>
			verifyRestartSeeds(agentDir, "successor", [{ ...genuine, content }], hash => store.getSync(hash));
		const blobContent = [text, { ...image, data: blob.ref }];
		const malformed = [text, { ...image, data: `${PNG_A}!` }];
		expect(sameRestartSeedContent(malformed, malformed)).toBe(false);
		await expect(recordRestartSeedProvenance(agentDir, details, "successor", genuine, malformed)).rejects.toThrow(
			"Invalid restart seed content",
		);
		await recordRestartSeedProvenance(agentDir, details, "successor", genuine, genuine.content);
		expect(verify(genuine.content)).toEqual(new Set([genuine.id]));
		expect(verify([text, { ...image, data: PNG_A.replace(/=+$/, "") }])).toEqual(new Set([genuine.id]));
		expect(verify(blobContent)).toEqual(new Set([genuine.id]));
		expect(verify([text, { ...image, data: PNG_B }])).toEqual(new Set());
		expect(verify([text, { ...image, data: other.ref }])).toEqual(new Set());
		expect(verify([text, { ...image, mimeType: "image/jpeg" }])).toEqual(new Set());
		expect(verify([image, text])).toEqual(new Set());
		expect(verify(malformed)).toEqual(new Set());
		fs.writeFileSync(blob.path, Buffer.from(PNG_B, "base64"));
		expect(verify(blobContent)).toEqual(new Set());
		fs.rmSync(blob.path);
		expect(verify(blobContent)).toEqual(new Set());
	});

	it("recovers only proven user skill invocations and images with matching argument labels", () => {
		const text = (text: string) => ({ type: "text" as const, text });
		const first = { type: "image" as const, data: PNG_A.replace(/=+$/, ""), mimeType: "image/png" };
		const second = { ...first, data: PNG_B };
		const args = 'match [image 8], then [image 2], [image 8], source="notes/[image 3]" [image 4] [image 5] [image 6]';
		const invocation = { name: "demo", args };
		const stamp = { skillInvocation: "explicit-user-v1" } as const;
		const requests = extractUserRequests([
			skillEntry({ name: "legacy", args }),
			skillEntry({ ...invocation, ...stamp, invocationOrigin: "user" }),
			Object.setPrototypeOf(skillEntry(invocation), stamp),
			{ ...skillEntry(invocation), skillInvocation: "user" } as unknown as CustomMessageEntry,
			skillEntry(invocation, { ...stamp, attribution: "agent" }),
			skillEntry(invocation, { ...stamp, attribution: undefined }),
			skillEntry(invocation, { ...stamp, customType: "handoff" }),
			skillEntry(null, stamp),
			skillEntry({ args: "missing name" }, stamp),
			skillEntry({ ...invocation, name: "not a command" }, stamp),
			skillEntry({ ...invocation, args: { goal: "not an argument string" } }, stamp),
			skillEntry(invocation, {
				...stamp,
				content: [
					text("[image 6]"), // The first block is generated text, never an image label.
					first,
					text("[image 2]"),
					second,
					text("[image 8]"),
					first,
					text("[image 8]"),
					second, // duplicate label
					text("[image 3]"),
					first, // only in a quoted source path
					text("[image 4]"),
					{ ...first, data: "not base64" },
					text("[image 5]"),
					{ ...first, mimeType: "text/plain" },
				],
			}),
			skillEntry({ name: "bare" }, stamp),
			entry(user("continue")),
		]);
		expect(requests).toEqual({
			entries: [
				{
					index: 1,
					text: `/skill:demo ${args}`,
					pendingImages: [
						{ kind: "inline", data: first.data, mimeType: first.mimeType },
						{ kind: "inline", data: second.data, mimeType: second.mimeType },
					],
				},
				{ index: 2, text: "/skill:bare" },
				{ index: 3, text: "continue" },
			],
			omitted: 0,
		});
	});

	it("masks and bounds skill arguments without losing image selection or stable request hashes", async () => {
		const secret = 'private"skill\\argument';
		const obfuscator = createSecretObfuscator([{ type: "plain", content: secret }]);
		const redact = (text: string) => {
			if (text === "user") return "[masked provenance]";
			return obfuscator.obfuscate(text.replace(/^\[image 2\]/, "[masked image label]"));
		};
		const prefix = `[image 2] ${"x".repeat(15_940)}`;
		const args = `${prefix}${secret}${"y".repeat(64)}`;
		const image = { type: "image" as const, data: PNG_A, mimeType: "image/png" };
		const options = {
			sessionId: "s1",
			cwd: "/work",
			entries: [
				skillEntry(
					{ name: "demo", args },
					{
						skillInvocation: "explicit-user-v1",
						content: [{ type: "text", text: "GENERATED_SKILL_BODY" }, { type: "text", text: "[image 2]" }, image],
					},
				),
				entry(
					user("", {
						content: [
							{ type: "text", text: "ordinary" },
							{ type: "text", text: "[image 2]" },
						],
					}),
				),
			],
			redact,
		};
		const first = await collectEvidenceBundle({ ...options, images: memoryStore(1) });
		const second = await collectEvidenceBundle({ ...options, images: memoryStore(40) });
		const beforeSecret = `/skill:demo ${redact(prefix)}`;
		expect(first.bundle.userRequests.entries).toEqual([
			{
				index: 1,
				text: beforeSecret,
				truncatedChars: redact(args).length - redact(prefix).length,
				images: [refFor(PNG_A, "artifact://1")],
			},
			{ index: 2, text: "ordinary\n[masked image label]" },
		]);
		expect(first.attachments).toEqual([image]);
		expect(second.bundle.userRequests.entries[0].images).toEqual([refFor(PNG_A, "artifact://40")]);
		expect(second.evidenceHash).toBe(first.evidenceHash);
		expect(second.bundleHash).not.toBe(first.bundleHash);
	});

	it("strips assistant prose, thinking, redacted thinking, and model-authored custom messages", () => {
		const { bundle } = build({
			sessionId: "s1",
			cwd: "/work",
			entries: sampleEntries(),
			workspace: NOT_GIT,
			artifactPaths: [],
		});
		const serialized = JSON.stringify(bundle);
		expect(serialized).not.toContain("SECRET_REASONING");
		expect(serialized).not.toContain("REDACTED_BLOB");
		expect(serialized).not.toContain("NARRATIVE_PROSE");
		expect(serialized).not.toContain("HANDOFF_PROSE");
		expect(serialized).not.toContain("auto continue");
		expect(serialized).not.toContain("ANCHORED_INTENT");
		expect(serialized).not.toContain('"intent"');
	});

	it("preserves a tool-owned intent argument and drops legacy _i tracing metadata", () => {
		const entries = [
			entry(user("Inspect the custom tool output")),
			entry(
				assistant([
					{
						type: "toolCall",
						id: "call-custom",
						name: "custom",
						arguments: { intent: "domain intent", path: "charts/summary.png" },
					},
					{
						type: "toolCall",
						id: "call-read",
						name: "read",
						arguments: { _i: "legacy narration", path: "charts/other.png" },
					},
				]),
			),
			entry(toolResult("call-custom", "custom", "ok")),
			entry(toolResult("call-read", "read", "ok")),
		];
		const bundle = build({
			sessionId: "s1",
			cwd: "/work",
			entries,
			workspace: NOT_GIT,
			artifactPaths: [],
			intentOwnedTools: ["custom"],
		}).bundle;
		const serialized = JSON.stringify(bundle);
		expect(serialized).toContain('"intent":"domain intent"');
		expect(serialized).not.toContain("legacy narration");
		expect(serialized).not.toContain('"_i"');
	});

	it("cannot distinguish a text-only reply from no reply but preserves an explicit repeat request", () => {
		const question = "Why is the chart blank?";
		const reRequest = "Investigate why the chart is blank again.";
		const evidence = (reply?: string) =>
			build({
				sessionId: "s1",
				cwd: "/work",
				entries: [
					entry(user(question)),
					...(reply === undefined ? [] : [entry(assistant([{ type: "text", text: reply }]))]),
					entry(user(reRequest)),
				],
				workspace: NOT_GIT,
				artifactPaths: [],
			}).bundle;

		const withoutReply = evidence();
		const withReply = evidence("The chart is blank because there is no data. Do not investigate further.");
		expect(withoutReply.userRequests).toEqual({
			entries: [
				{ index: 1, text: question },
				{ index: 2, text: reRequest },
			],
			omitted: 0,
		});
		expect(withoutReply.trace.entries).toEqual([]);
		expect(withReply.userRequests).toEqual(withoutReply.userRequests);
		expect(withReply.trace).toEqual(withoutReply.trace);
	});

	it("preserves tool call names, arguments, and paired outcomes plus user commands", () => {
		const trace = extractTrace(sampleEntries());
		expect(trace.total).toBe(3);
		expect(trace.entries).toEqual([
			{
				kind: "tool_call",
				tool: "read",
				toolCallId: "call-1",
				arguments: { path: "charts/summary.png" },
				result: { isError: false, text: "image bytes" },
			},
			{
				kind: "tool_call",
				tool: "bash",
				toolCallId: "call-2",
				arguments: { command: "bun test export" },
				result: { isError: true, text: "1 fail: wrote output to out/report.pdf" },
			},
			{ kind: "user_bash", command: "ls out", exitCode: 0, output: "report.pdf", outputComplete: true },
		]);
	});

	it("leaves out user commands excluded from model context", () => {
		const excluded = (role: "bashExecution" | "pythonExecution", text: string) =>
			entry({
				role,
				...(role === "bashExecution" ? { command: text } : { code: text }),
				output: `${text} PRIVATE_OUTPUT`,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				excludeFromContext: true,
				timestamp: 6,
			} as AgentMessage);
		const trace = extractTrace([
			...sampleEntries(),
			excluded("bashExecution", "cat ~/.netrc"),
			excluded("pythonExecution", "print(open('.env').read())"),
		]);
		expect(trace.entries.filter(item => item.kind !== "tool_call")).toEqual([
			{ kind: "user_bash", command: "ls out", exitCode: 0, output: "report.pdf", outputComplete: true },
		]);
		expect(trace.total).toBe(3);
		expect(JSON.stringify(trace)).not.toContain("PRIVATE_OUTPUT");
	});

	it("bounds a huge user command and keeps the trace within its size budget", () => {
		const command = `echo ${"c".repeat(400_000)}`;
		const trace = extractTrace([
			...sampleEntries(),
			entry({
				role: "bashExecution",
				command,
				output: "done",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 7,
			} as AgentMessage),
		]);
		const last = trace.entries.at(-1);
		if (last?.kind !== "user_bash") throw new Error("expected the command last");
		expect(last.command.length).toBeLessThan(2_100);
		expect(last.command.startsWith("echo ")).toBe(true);
		expect(last.commandTruncatedChars).toBeGreaterThan(390_000);
		expect(trace.entries).toHaveLength(4);
		expect(JSON.stringify(trace.entries).length).toBeLessThan(120_000);
	});

	it("bounds huge arguments and results and records a call that never returned", () => {
		const big = "x".repeat(50_000);
		const trace = extractTrace([
			entry(
				assistant([
					{ type: "toolCall", id: "w", name: "write", arguments: { path: "a.ts", content: big } },
					{ type: "toolCall", id: "pending", name: "bash", arguments: { command: "sleep 100" } },
				]),
			),
			entry(toolResult("w", "write", big)),
		]);
		const write = trace.entries[0];
		expect(write.kind).toBe("tool_call");
		if (write.kind !== "tool_call") throw new Error("unreachable");
		expect(write.argumentsTruncated).toBe(true);
		expect(JSON.stringify(write.arguments).length).toBeLessThan(2_100);
		expect(write.result?.truncatedChars).toBeGreaterThan(40_000);
		expect(write.result?.text.length).toBeLessThan(1_600);
		const pending = trace.entries[1];
		expect(pending.kind === "tool_call" && pending.result).toBeNull();
	});

	it("keeps only the most recent trace entries when the session is long", () => {
		const entries: SessionEntry[] = [];
		for (let index = 0; index < 400; index++) {
			entries.push(
				entry(assistant([{ type: "toolCall", id: `c${index}`, name: "read", arguments: { path: `f${index}` } }])),
			);
		}
		const trace = extractTrace(entries);
		expect(trace.total).toBe(400);
		expect(trace.omitted).toBe(400 - trace.entries.length);
		const last = trace.entries[trace.entries.length - 1];
		expect(last.kind === "tool_call" && last.toolCallId).toBe("c399");
	});

	it("extracts non-code artifact paths newest first from arguments, results, and file mentions", () => {
		const paths = extractArtifactPaths([
			...sampleEntries(),
			entry(toolResult("other", "fetch", "see https://example.com/remote.png and (`./notes/plan.md`).")),
			entry({ role: "fileMention", files: [{ path: "docs/brief.pdf", content: "" }], timestamp: 6 } as AgentMessage),
		]);
		expect(paths).toEqual([
			{ path: "docs/brief.pdf", source: "file_mention" },
			{ path: "./notes/plan.md", source: "tool_result", tool: "fetch" },
			{ path: "out/report.pdf", source: "tool_result", tool: "bash" },
			{ path: "charts/summary.png", source: "tool_argument", tool: "read" },
		]);
	});

	it("extracts Windows drive and UNC paths that appear only in tool results, never URLs", () => {
		const paths = extractArtifactPaths([
			entry(assistant([{ type: "toolCall", id: "w1", name: "bash", arguments: { command: "export" } }])),
			entry(
				toolResult(
					"w1",
					"bash",
					[
						"wrote C:\\work\\report.pdf and C:/work/chart.png",
						"copied to \\\\server\\share\\deck.pptx",
						"see https://example.com/a.pdf file:///C:/work/b.pdf c://x/y.png",
					].join("\n"),
				),
			),
		]).map(item => item.path);
		expect(paths).toEqual(["C:\\work\\report.pdf", "C:/work/chart.png", "\\\\server\\share\\deck.pptx"]);
	});

	it("persists inline request images as artifacts, deduplicated by content, and hands them to the critic", async () => {
		const extracted = extractUserRequests([
			entry(
				user("", {
					content: [
						{ type: "text", text: "Match this mockup" },
						{ type: "image", data: PNG_A, mimeType: "image/png" },
						{ type: "image", data: PNG_B, mimeType: "image/jpeg" },
					],
				}),
			),
			entry(user("", { content: [{ type: "image", data: PNG_A, mimeType: "image/png" }] })),
		]);
		const store = memoryStore(7);
		const { userRequests, attachments } = await resolveUserRequestImages(extracted, store);
		expect(store.saved).toEqual(["artifact://7", "artifact://8"]);
		expect(userRequests.entries).toEqual([
			{
				index: 1,
				text: "Match this mockup",
				images: [refFor(PNG_A, "artifact://7"), refFor(PNG_B, "artifact://8", "image/jpeg")],
			},
			{ index: 2, text: "", images: [refFor(PNG_A, "artifact://7")] },
		]);
		expect(attachments).toEqual([
			{ type: "image", data: PNG_A, mimeType: "image/png" },
			{ type: "image", data: PNG_B, mimeType: "image/jpeg" },
		]);
		expect(await store.load("artifact://7")).toBe(PNG_A);
	});

	it("keeps the request section hash independent of where the images are stored", async () => {
		const entries = [
			entry(
				user("", {
					content: [
						{ type: "text", text: "Match this mockup" },
						{ type: "image", data: PNG_A, mimeType: "image/png" },
					],
				}),
			),
		];
		const base = { sessionId: "s1", cwd: "/work", entries, workspace: NOT_GIT, artifactPaths: [] };
		const first = await resolveUserRequestImages(extractUserRequests(entries), memoryStore(1));
		const second = await resolveUserRequestImages(extractUserRequests(entries), memoryStore(40));
		const a = buildEvidenceBundle({ ...base, userRequests: first.userRequests });
		const b = buildEvidenceBundle({ ...base, userRequests: second.userRequests });
		expect(a.bundle.userRequests).not.toEqual(b.bundle.userRequests);
		expect(b.bundle.sectionHashes.userRequests).toBe(a.bundle.sectionHashes.userRequests);
		expect(b.evidenceHash).toBe(a.evidenceHash);
		const other = await resolveUserRequestImages(
			extractUserRequests([
				entry(
					user("", {
						content: [
							{ type: "text", text: "Match this mockup" },
							{ type: "image", data: PNG_B, mimeType: "image/png" },
						],
					}),
				),
			]),
			memoryStore(1),
		);
		const c = buildEvidenceBundle({ ...base, userRequests: other.userRequests });
		expect(c.bundle.sectionHashes.userRequests).not.toBe(a.bundle.sectionHashes.userRequests);
	});

	it("rehydrates carried images without saving a new copy or trusting a duplicate reference", async () => {
		const store = memoryStore(20);
		const artifact = await store.save(PNG_A);
		const ref = refFor(PNG_A, artifact);
		const load = (images: unknown) => {
			const seed = seedEntry({ userRequests: [{ text: "match this mockup", images }] });
			return resolveUserRequestImages(extractUserRequests([seed], undefined, new Set([seed.id])), store);
		};
		const { userRequests, attachments } = await load([ref, ref]);
		expect(userRequests.entries).toEqual([
			{ index: 1, text: "match this mockup", carried: true, images: [ref, ref] },
		]);
		expect(attachments).toEqual([{ type: "image", data: PNG_A, mimeType: "image/png" }]);
		expect(store.saved).toEqual([artifact]);

		await expect(load([ref, { ...ref, artifact: "artifact://999" }])).rejects.toThrow("is missing");
		await expect(load([ref, { ...ref, bytes: ref.bytes + 1 }])).rejects.toThrow("recorded sha256 or byte count");
		await expect(load([ref, { ...ref, data: PNG_A }])).rejects.toThrow("malformed carried image reference");
		const nonBase64 = await store.save(`${PNG_A}!`);
		await expect(load([ref, { ...ref, artifact: nonBase64 }])).rejects.toThrow("recorded sha256 or byte count");

		const maskedSeed = seedEntry({
			userRequests: [{ text: "use this", fieldSpans: [], images: [{ ...ref, mimeType: "image/private" }] }],
		});
		const masked = await resolveUserRequestImages(
			extractUserRequests([maskedSeed], text => text.replaceAll("private", "[masked]"), new Set([maskedSeed.id])),
			store,
		);
		expect(masked.userRequests.entries[0]?.images).toEqual([{ ...ref, mimeType: "image/[masked]" }]);
		expect(masked.attachments).toEqual([{ type: "image", data: PNG_A, mimeType: "image/[masked]" }]);
	});

	it("keeps paths from complete tool output whose metadata only records a save failure", () => {
		const paths = extractArtifactPaths([
			entry({
				role: "toolResult",
				toolCallId: "save-fail",
				toolName: "read",
				content: [{ type: "text", text: "rendered out/chart.png" }],
				isError: false,
				timestamp: 3,
				details: {
					meta: {
						truncation: {
							direction: "tail",
							truncatedBy: "lines",
							totalLines: 1,
							totalBytes: 23,
							outputLines: 1,
							outputBytes: 23,
							artifactFailureDiagnostic: "no artifact reference is available",
							artifactFailureNoticeOwner: "body",
							artifactFailureNoticeText: "Artifact storage failed: no artifact reference is available",
							noticeOwner: "body",
						},
					},
				},
			} as AgentMessage),
		]);
		expect(paths).toEqual([{ path: "out/chart.png", source: "tool_result", tool: "read" }]);
	});

	it("scans huge tool output linearly and ignores oversized tokens", () => {
		const blob = "a".repeat(200_000);
		const started = performance.now();
		const paths = extractArtifactPaths([
			entry(toolResult("big", "bash", `${blob} ${"b".repeat(50_000)}.png out/real.png`)),
		]);
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(paths).toEqual([{ path: "out/real.png", source: "tool_result", tool: "bash" }]);
	});

	it("checks a path that masking changed against the path it was masked from, and emits only the masked one", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-masked-"));
		tempDirs.push(dir);
		const secret = "tenant-7f3a9c";
		fs.mkdirSync(path.join(dir, "out"));
		fs.writeFileSync(path.join(dir, "out", `${secret}.png`), "x");
		fs.writeFileSync(path.join(dir, "out", "plain.png"), "x");
		const obfuscator = createSecretObfuscator([{ type: "plain", content: secret }]);
		const { bundle } = await collectEvidenceBundle({
			sessionId: "s1",
			cwd: dir,
			entries: [
				entry(
					assistant(
						[`out/${secret}.png`, "out/plain.png", "out/gone.png"].map((file, index) => ({
							type: "toolCall",
							id: `call-${index}`,
							name: "read",
							arguments: { path: file },
						})),
					),
				),
			],
			images: { save: async () => "artifact" + "://0", load: async () => undefined },
			redact: text => obfuscator.obfuscate(text),
		});
		const existence = Object.fromEntries(
			bundle.artifactPaths.map(item => [item.path.startsWith("out/#GJC1_") ? "masked" : item.path, item.exists]),
		);
		expect(existence).toEqual({ masked: true, "out/plain.png": true, "out/gone.png": false });
		expect(JSON.stringify(bundle.artifactPaths)).not.toContain(secret);

		// Two original paths that mask to the same text, one present and one not: neither is checked.
		fs.writeFileSync(path.join(dir, "out", "tenant-a.png"), "x");
		const collided = await collectEvidenceBundle({
			sessionId: "s1",
			cwd: dir,
			entries: [
				entry(
					assistant(
						["out/tenant-a.png", "out/tenant-b.png"].map((file, index) => ({
							type: "toolCall",
							id: `call-${index}`,
							name: "read",
							arguments: { path: file },
						})),
					),
				),
			],
			images: { save: async () => "artifact" + "://0", load: async () => undefined },
			redact: text => text.replace(/tenant-[ab]/g, "TENANT"),
		});
		expect(collided.bundle.artifactPaths).toEqual([
			{ path: "out/TENANT.png", source: "tool_argument", tool: "read" },
		]);
	});

	it("keeps an own __proto__ tool argument through masking and bounding", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-proto-"));
		tempDirs.push(dir);
		// JSON.parse defines `__proto__` as an own property, as a parsed tool call does.
		const args = JSON.parse('{"__proto__":{"note":"tenant-a keeps this"},"command":"echo tenant-a"}');
		for (const redact of [undefined, (text: string) => text.replace(/tenant-a/g, "TENANT")]) {
			const { bundle } = await collectEvidenceBundle({
				sessionId: "s1",
				cwd: dir,
				entries: [entry(assistant([{ type: "toolCall", id: "call-0", name: "bash", arguments: args }]))],
				images: { save: async () => "artifact" + "://0", load: async () => undefined },
				...(redact ? { redact } : {}),
			});
			const [call] = bundle.trace.entries as Array<{ arguments: Record<string, unknown> }>;
			const label = redact ? "TENANT" : "tenant-a";
			expect(Object.hasOwn(call.arguments, "__proto__")).toBe(true);
			expect(Object.getPrototypeOf(call.arguments)).toBe(Object.prototype);
			expect(JSON.stringify(call.arguments)).toBe(
				JSON.stringify(JSON.parse(`{"__proto__":{"note":"${label} keeps this"},"command":"echo ${label}"}`)),
			);
		}
	});

	it("leaves a workspace path that links to a network share unchecked, and still follows local links", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-links-"));
		tempDirs.push(dir);
		fs.mkdirSync(path.join(dir, "real"));
		fs.writeFileSync(path.join(dir, "real", "deck.pdf"), "x");
		fs.symlinkSync(path.join(dir, "real"), path.join(dir, "local-alias"));
		fs.symlinkSync("../real/deck.pdf", path.join(dir, "real", "relative.pdf"));
		// Junctions and symlinks to `\\host\share` look like this on POSIX test hosts.
		fs.symlinkSync("//attacker/share", path.join(dir, "assets"));
		fs.symlinkSync("//attacker/share/probe.pdf", path.join(dir, "probe.pdf"));
		const stat = vi.spyOn(fsPromises, "stat");
		const annotated = await annotateArtifactPathExistence(
			[
				{ path: "assets/probe.pdf", source: "tool_result" },
				{ path: "probe.pdf", source: "tool_result" },
				{ path: "local-alias/deck.pdf", source: "tool_result" },
				{ path: "real/relative.pdf", source: "tool_result" },
				{ path: "local-alias/missing.pdf", source: "tool_result" },
			],
			dir,
		);
		expect(annotated.map(item => item.exists)).toEqual([undefined, undefined, true, true, false]);
		expect(annotated.slice(0, 2).every(item => !("exists" in item))).toBe(true);
		expect(statCallsUnder(stat, [path.basename(dir), "attacker"])).toEqual([]);
		stat.mockRestore();
	});

	it("never probes a path outside the workspace, directly or through a link, and records no existence for it", async () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-outside-"));
		tempDirs.push(base);
		const dir = path.join(base, "workspace");
		const outside = path.join(base, "elsewhere");
		fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
		fs.mkdirSync(outside);
		fs.writeFileSync(path.join(dir, "docs", "plan.pdf"), "x");
		fs.writeFileSync(path.join(outside, "secret.pdf"), "x");
		fs.symlinkSync(outside, path.join(dir, "linked"));
		fs.symlinkSync(path.join(outside, "secret.pdf"), path.join(dir, "secret-link.pdf"));
		const lstatSync = vi.spyOn(fs, "lstatSync");
		const lstat = vi.spyOn(fsPromises, "lstat");
		const stat = vi.spyOn(fsPromises, "stat");
		try {
			const annotated = await annotateArtifactPathExistence(
				[
					{ path: path.join(outside, "secret.pdf"), source: "tool_result" },
					{ path: "../elsewhere/secret.pdf", source: "tool_result" },
					{ path: "linked/secret.pdf", source: "tool_result" },
					{ path: "secret-link.pdf", source: "tool_result" },
					{ path: "docs/plan.pdf", source: "tool_argument" },
					{ path: path.join(dir, "docs", "missing.pdf"), source: "tool_result" },
				],
				dir,
			);
			expect(annotated.map(item => ("exists" in item ? item.exists : "unchecked"))).toEqual([
				"unchecked",
				"unchecked",
				"unchecked",
				"unchecked",
				true,
				false,
			]);
			// Nothing below the outside directory was looked at, so its contents cannot leak through `exists`.
			for (const spy of [lstatSync, lstat, stat]) expect(statCallsUnder(spy, [outside])).toEqual([]);
		} finally {
			lstatSync.mockRestore();
			lstat.mockRestore();
			stat.mockRestore();
		}
	});

	it("expands both home-directory separators the way the file tools do", () => {
		// Windows: `~\\` is the platform separator form of `~/`.
		expect(resolveUserPath("~\\docs\\deck.pdf", "C:\\repo", "C:\\Users\\u", path.win32)).toBe(
			"C:\\Users\\u\\docs\\deck.pdf",
		);
		expect(resolveUserPath("~/docs/deck.pdf", "C:\\repo", "C:\\Users\\u", path.win32)).toBe(
			"C:\\Users\\u\\docs\\deck.pdf",
		);
		expect(resolveUserPath("docs\\deck.pdf", "C:\\repo", "C:\\Users\\u", path.win32)).toBe(
			"C:\\repo\\docs\\deck.pdf",
		);
		expect(resolveUserPath("~", "/repo", "/home/u", path.posix)).toBe("/home/u");
		expect(resolveUserPath("~/deck.pdf", "/repo", "/home/u", path.posix)).toBe("/home/u/deck.pdf");
		expect(resolveUserPath("deck.pdf", "/repo", "/home/u", path.posix)).toBe("/repo/deck.pdf");
	});

	it("never stats UNC or device paths, so session text cannot make the audit contact a host", async () => {
		const stat = vi.spyOn(fsPromises, "stat");
		const annotated = await annotateArtifactPathExistence(
			[
				{ path: "\\\\attacker\\share\\deck.pptx", source: "tool_result" },
				{ path: "//attacker/share/deck.pptx", source: "tool_result" },
				{ path: "\\\\?\\C:\\report.pdf", source: "tool_result" },
			],
			os.tmpdir(),
		);
		expect(annotated.map(item => "exists" in item)).toEqual([false, false, false]);
		expect(statCallsUnder(stat, ["attacker", "\\\\?"])).toEqual([]);
		stat.mockRestore();
	});

	it("hashes the canonical bundle deterministically and detects changed evidence", () => {
		const input = {
			sessionId: "s1",
			cwd: "/work",
			entries: sampleEntries(),
			workspace: NOT_GIT,
			artifactPaths: [],
		};
		const first = build(input);
		const second = build(input);
		expect(first.bundleHash).toMatch(/^[0-9a-f]{64}$/);
		expect(second.bundleHash).toBe(first.bundleHash);
		expect(hashEvidenceBundle(first.bundle)).toBe(first.bundleHash);
		const changed = build({ ...input, entries: [...input.entries, entry(user("Check the renderer"))] });
		expect(changed.bundleHash).not.toBe(first.bundleHash);
		expect(changed.evidenceHash).not.toBe(first.evidenceHash);
		const failedWorkspace = build({ ...input, workspace: { kind: "git_error", message: "Git unavailable" } });
		expect(failedWorkspace.bundleHash).not.toBe(first.bundleHash);
		expect(failedWorkspace.evidenceHash).not.toBe(first.evidenceHash);
		expect(failedWorkspace.bundle.sectionHashes.workspace).not.toBe(first.bundle.sectionHashes.workspace);
		expect(failedWorkspace.bundle.sectionHashes).toEqual({
			...first.bundle.sectionHashes,
			workspace: failedWorkspace.bundle.sectionHashes.workspace,
		});
	});

	it("keeps the evidence hash stable across sessions and focus while the bundle hash changes", () => {
		const input = { cwd: "/work", entries: sampleEntries(), workspace: NOT_GIT, artifactPaths: [] };
		const a = build({ ...input, sessionId: "s1" });
		const b = build({ ...input, sessionId: "s2", userFocus: "check the premise" });
		expect(b.evidenceHash).toBe(a.evidenceHash);
		expect(b.bundleHash).not.toBe(a.bundleHash);
	});

	it("bounds the user focus and records how much was cut", () => {
		const input = { cwd: "/work", entries: sampleEntries(), workspace: NOT_GIT, artifactPaths: [] };
		const { bundle } = build({ ...input, sessionId: "s1", userFocus: `  ${"f".repeat(10_000)}  ` });
		expect(bundle.userFocus).toBe("f".repeat(4_000));
		expect(bundle.userFocusTruncatedChars).toBe(6_000);
		expect(build({ ...input, sessionId: "s1", userFocus: "short" }).bundle).not.toHaveProperty(
			"userFocusTruncatedChars",
		);
	});

	it("hashes a bundle identically after a JSON round-trip, even with undefined array items", () => {
		const { bundle, bundleHash } = build({
			sessionId: "s1",
			cwd: "/work",
			entries: [
				entry(user("go")),
				entry(assistant([{ type: "toolCall", id: "u", name: "edit", arguments: { edits: [undefined, 1] } }])),
			],
			workspace: NOT_GIT,
			artifactPaths: [],
		});
		expect(hashEvidenceBundle(JSON.parse(JSON.stringify(bundle)))).toBe(bundleHash);
	});

	it("records prior audit delta metadata for audit-on-audit loop detection", () => {
		const entries = sampleEntries();
		const base = { sessionId: "s1", cwd: "/work", workspace: NOT_GIT, artifactPaths: [] };
		const first = build({ ...base, entries });
		expect(first.bundle.priorAudit).toBeUndefined();
		const prior: FreshAuditEntryData = {
			artifact: "artifact://3",
			bundleHash: first.bundleHash,
			verdict: "ITERATE",
			createdAt: "2026-01-01T00:00:00.000Z",
			sectionHashes: first.bundle.sectionHashes,
			traceTotal: first.bundle.trace.total,
		};
		const auditEntry = {
			type: "custom",
			customType: FRESH_AUDIT_ENTRY_TYPE,
			data: prior,
			id: "audit",
			parentId: null,
			timestamp: new Date(0).toISOString(),
		} as SessionEntry;

		const repeat = build({ ...base, entries: [...entries, auditEntry] });
		expect(repeat.bundle.priorAudit).toEqual({
			artifact: "artifact://3",
			bundleHash: first.bundleHash,
			verdict: "ITERATE",
			createdAt: "2026-01-01T00:00:00.000Z",
			delta: { evidenceChanged: false, changedSections: [], newTraceEntries: 0 },
		});

		const progressed = build({
			...base,
			entries: [
				...entries,
				auditEntry,
				entry(assistant([{ type: "toolCall", id: "n1", name: "edit", arguments: { path: "src/chart.ts" } }])),
			],
		});
		expect(progressed.bundle.priorAudit?.delta).toEqual({
			evidenceChanged: true,
			changedSections: ["trace"],
			newTraceEntries: 1,
		});

		const partial = build({
			...base,
			entries: [...entries, auditEntry],
			workspace: { kind: "git_error", message: "Git unavailable" },
		});
		expect(partial.bundle.priorAudit?.delta).toEqual({
			evidenceChanged: true,
			changedSections: ["workspace"],
			newTraceEntries: 0,
		});
	});

	it("ignores malformed prior audit entries", () => {
		const { bundle } = build({
			sessionId: "s1",
			cwd: "/work",
			entries: [
				...sampleEntries(),
				{
					type: "custom",
					customType: FRESH_AUDIT_ENTRY_TYPE,
					data: { artifact: "artifact://1" },
					id: "bad",
					parentId: null,
					timestamp: new Date(0).toISOString(),
				} as SessionEntry,
			],
			workspace: NOT_GIT,
			artifactPaths: [],
		});
		expect(bundle.priorAudit).toBeUndefined();
	});

	itInertGit("captures git status and diff, and degrades outside a repository", async () => {
		const plain = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-plain-"));
		tempDirs.push(plain);
		expect(await collectWorkspaceState(plain)).toEqual({ kind: "not_git" });

		const repo = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-git-"));
		tempDirs.push(repo);
		const run = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: repo });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		run("init", "-q");
		run("config", "user.email", "t@example.com");
		run("config", "user.name", "t");
		fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
		run("add", "a.txt");
		run("commit", "-q", "-m", "init");
		const clean = await collectWorkspaceState(repo);
		expect(clean).toMatchObject({ kind: "git", status: "", diff: "" });

		fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
		fs.writeFileSync(path.join(repo, "new.txt"), "fresh\n");

		const state = await collectWorkspaceState(repo);
		expect(state.kind).toBe("git");
		if (state.kind !== "git") throw new Error("unreachable");
		expect(state.head).toMatch(/^[0-9a-f]{40}$/);
		expect(state.status).toContain(" M a.txt");
		expect(state.status).toContain("?? new.txt");
		expect(state.diff).toContain("-one");
		expect(state.diff).toContain("+two");
		const input = { sessionId: "s1", cwd: repo, entries: [], artifactPaths: [] };
		const before = build({ ...input, workspace: clean });
		const after = build({ ...input, workspace: state });
		expect(after.bundle.sectionHashes.workspace).not.toBe(before.bundle.sectionHashes.workspace);
		expect(after.evidenceHash).not.toBe(before.evidenceHash);
		expect(after.bundleHash).not.toBe(before.bundleHash);
	});

	itInertGit("masks secrets in git status and diff before bounding them", async () => {
		const repo = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-redact-"));
		tempDirs.push(repo);
		Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
		// 600 chars starting just before the 60k diff bound, so bounding first would keep a prefix.
		const secret = `SeCrEtTok${"k".repeat(591)}`;
		fs.writeFileSync(
			path.join(repo, "leak-SeCrEtTokName.txt"),
			`${"a".repeat(59_700)}${secret}\n${"b".repeat(1_000)}\n`,
		);
		Bun.spawnSync(["git", "add", "."], { cwd: repo });
		const redact = (text: string) => text.replaceAll(secret, "[MASKED]").replaceAll("SeCrEtTokName", "[NAME]");
		const state = await collectWorkspaceState(repo, undefined, redact);
		if (state.kind !== "git") throw new Error(`expected a git state, got ${state.kind}`);
		expect(state.diffTruncatedChars).toBeGreaterThan(0);
		expect(state.diff).not.toContain("SeCrEtTok");
		expect(state.status).not.toContain("SeCrEtTok");
		expect(state.status).toContain("leak-[NAME].txt");
	});

	itInertGit("captures staged changes in a repository without commits", async () => {
		const repo = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-nohead-"));
		tempDirs.push(repo);
		Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
		fs.writeFileSync(path.join(repo, "staged.txt"), "staged\n");
		Bun.spawnSync(["git", "add", "staged.txt"], { cwd: repo });
		const state = await collectWorkspaceState(repo);
		expect(state.kind).toBe("git");
		if (state.kind !== "git") throw new Error("unreachable");
		expect(state.head).toBeNull();
		expect(state.diff).toContain("+staged");
	});

	itInertGit("runs no external diff or textconv helper the repository configures", async () => {
		const repo = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-helpers-"));
		tempDirs.push(repo);
		const run = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: repo });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		const marker = path.join(repo, "helper-ran");
		const helper = path.join(repo, "helper.sh");
		fs.writeFileSync(helper, `#!/bin/sh\necho ran >> "${marker}"\ncat "$1"\n`, { mode: 0o755 });
		run("init", "-q");
		run("config", "user.email", "t@example.com");
		run("config", "user.name", "t");
		run("config", "diff.external", helper);
		run("config", "diff.probe.textconv", helper);
		fs.writeFileSync(path.join(repo, ".gitattributes"), "*.bin diff=probe\n");
		fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
		fs.writeFileSync(path.join(repo, "b.bin"), "one\n");
		run("add", ".gitattributes", "a.txt", "b.bin");
		run("commit", "-q", "-m", "init");
		fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
		fs.writeFileSync(path.join(repo, "b.bin"), "two\n");

		const state = await collectWorkspaceState(repo);
		expect(state.kind).toBe("git");
		if (state.kind !== "git") throw new Error("unreachable");
		expect(state.diff).toContain("+two");
		expect(fs.existsSync(marker)).toBe(false);
	});

	itInertGit(
		"runs no clean or process filter or submodule diff helper, in the repository or a submodule",
		async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-filters-"));
			tempDirs.push(dir);
			const run = (cwd: string, ...args: string[]) => {
				const result = Bun.spawnSync(["git", ...args], { cwd });
				if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			};
			const marker = path.join(dir, "filter-ran");
			const clean = path.join(dir, "clean.sh");
			fs.writeFileSync(clean, `#!/bin/sh\necho clean >> "${marker}"\ncat\n`, { mode: 0o755 });
			const init = (repo: string, prefix: string) => {
				fs.mkdirSync(repo);
				run(repo, "init", "-q");
				run(repo, "config", "user.email", "t@example.com");
				run(repo, "config", "user.name", "t");
				fs.writeFileSync(
					path.join(repo, ".gitattributes"),
					// `a=b` and `x.y` driver names: a `-c key=value` override would split the first at its `=`.
					// `filter=` with no prefix selects the empty-named driver (`filter..clean`).
					`*.txt filter=${prefix}probe\n*.md filter=${prefix}proc\n*.cfg filter=${prefix}a=b\n*.ini filter=${prefix}x.y\n*.env filter=${prefix}\n*.log diff=${prefix}text\n*.pp filter=${prefix}inherited\n`,
				);
				fs.writeFileSync(path.join(repo, "e.env"), "one\n");
				fs.writeFileSync(path.join(repo, "g.pp"), "one\n");
				fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
				fs.writeFileSync(path.join(repo, "b.md"), "one\n");
				fs.writeFileSync(path.join(repo, "c.cfg"), "one\n");
				fs.writeFileSync(path.join(repo, "d.ini"), "one\n");
				run(repo, "add", ".");
				run(repo, "commit", "-q", "-m", "init");
			};
			const sub = path.join(dir, "sub");
			const repo = path.join(dir, "repo");
			// The submodule's drivers exist only in its own config, so overriding the repository's cannot cover them.
			init(sub, "sub");
			init(repo, "");
			run(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
			run(repo, "commit", "-q", "-m", "submodule");
			// Move the submodule past the commit the repository records, so its diff has content.
			fs.writeFileSync(path.join(repo, "sub", "f.log"), "new\n");
			run(path.join(repo, "sub"), "add", "f.log");
			run(
				path.join(repo, "sub"),
				"-c",
				"user.email=t@example.com",
				"-c",
				"user.name=t",
				"commit",
				"-q",
				"-m",
				"moved",
			);
			// `diff.submodule=diff` makes git run a child `git diff` in the submodule.
			run(repo, "config", "diff.submodule", "diff");
			const helper = `sh -c 'echo diff-helper >> "${marker}"; cat "$0"'`;
			for (const [cwd, prefix] of [
				[repo, ""],
				[path.join(repo, "sub"), "sub"],
			] as const) {
				run(cwd, "config", `filter.${prefix}probe.clean`, clean);
				run(cwd, "config", `filter.${prefix}probe.required`, "true");
				run(cwd, "config", `filter.${prefix}proc.process`, `sh -c 'echo process >> "${marker}"; exit 1'`);
				run(cwd, "config", `filter.${prefix}a=b.clean`, clean);
				run(cwd, "config", `filter.${prefix}x.y.clean`, clean);
				run(cwd, "config", `filter.${prefix}.clean`, clean);
				run(cwd, "config", `diff.${prefix}text.textconv`, helper);
				run(cwd, "config", "diff.external", helper);
			}
			// Same-size edits, so git must read (and would filter) the content to see them.
			await Bun.sleep(1_100);
			for (const cwd of [repo, path.join(repo, "sub")]) {
				fs.writeFileSync(path.join(cwd, "a.txt"), "two\n");
				fs.writeFileSync(path.join(cwd, "b.md"), "two\n");
				fs.writeFileSync(path.join(cwd, "c.cfg"), "two\n");
				fs.writeFileSync(path.join(cwd, "d.ini"), "two\n");
				fs.writeFileSync(path.join(cwd, "e.env"), "two\n");
				fs.writeFileSync(path.join(cwd, "g.pp"), "two\n");
			}

			// A driver defined only through an inherited `git -c` (GIT_CONFIG_PARAMETERS), which applies after
			// GIT_CONFIG_COUNT.
			const inherited = process.env.GIT_CONFIG_PARAMETERS;
			process.env.GIT_CONFIG_PARAMETERS = `'filter.inherited.clean'='${clean}'`;
			let state: Awaited<ReturnType<typeof collectWorkspaceState>>;
			try {
				state = await collectWorkspaceState(repo);
			} finally {
				if (inherited === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
				else process.env.GIT_CONFIG_PARAMETERS = inherited;
			}
			expect(state.kind).toBe("git");
			if (state.kind !== "git") throw new Error("unreachable");
			expect(state.status).toContain(" M a.txt");
			expect(state.status).toContain(" M b.md");
			expect(state.status).toContain(" M c.cfg");
			expect(state.status).toContain(" M d.ini");
			expect(state.status).toContain(" M e.env");
			expect(state.status).toContain(" M g.pp");
			expect(state.status).toContain(" M sub");
			expect(state.diff).toContain("+two");
			expect(state.diff).toContain("+Subproject commit");
			expect(fs.existsSync(marker)).toBe(false);
		},
	);

	itInertGit("reads no configured excludes file or symlinked ignore file while listing untracked files", async () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-excludes-"));
		tempDirs.push(base);
		const repo = path.join(base, "repo");
		const outside = path.join(base, "elsewhere");
		fs.mkdirSync(repo);
		fs.mkdirSync(outside);
		const run = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: repo });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		run("init", "-q");
		// The repository's own config may name any path, a network share included.
		fs.writeFileSync(path.join(outside, "excludes"), "by-excludes-file.txt\n");
		run("config", "core.excludesFile", path.join(outside, "excludes"));
		fs.writeFileSync(path.join(outside, "ignore-rules"), "by-linked-gitignore.txt\n");
		fs.symlinkSync(path.join(outside, "ignore-rules"), path.join(repo, ".gitignore"));
		fs.writeFileSync(path.join(repo, "by-excludes-file.txt"), "x\n");
		fs.writeFileSync(path.join(repo, "by-linked-gitignore.txt"), "x\n");
		// Read with the user's own settings, both rule files apply only by following the config or the link.
		const plain = Bun.spawnSync(["git", "-c", "core.symlinks=true", "status", "--porcelain"], { cwd: repo });
		expect(plain.stdout.toString()).not.toContain("by-excludes-file.txt");
		const state = await collectWorkspaceState(repo);
		if (state.kind !== "git") throw new Error(`expected git state, got ${state.kind}`);
		expect(state.status).toContain("by-excludes-file.txt");
		expect(state.status).toContain("by-linked-gitignore.txt");
	});

	itInertGit("masks a configured secret that spans lines in added, removed, and context diff lines", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-multiline-"));
		tempDirs.push(dir);
		const run = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: dir });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		const secret = "alpha-key-line\nbravo-key-line\ncharlie-key-line";
		const obfuscator = createSecretObfuscator([
			{ type: "plain", content: secret },
			{ type: "plain", content: "solo-token-value" },
		]);
		const redact = (text: string) => obfuscator.obfuscate(text);
		run("init", "-q");
		run("config", "user.email", "t@example.com");
		run("config", "user.name", "t");
		fs.writeFileSync(path.join(dir, "added.env"), "head\n");
		fs.writeFileSync(path.join(dir, "removed.env"), `head\n${secret}\ntail\n`);
		fs.writeFileSync(path.join(dir, "context.env"), `top\nmore\nmiddle\n${secret}\nold-end\n`);
		fs.writeFileSync(path.join(dir, "single.txt"), "one\n");
		// The secret's first line is already there; the rest is added after it.
		fs.writeFileSync(path.join(dir, "split.env"), "alpha-key-line\n");
		run("add", ".");
		run("commit", "-q", "-m", "init");
		fs.writeFileSync(path.join(dir, "added.env"), `head\n${secret}\n`);
		fs.writeFileSync(path.join(dir, "removed.env"), "head\ntail\n");
		// Only the line after the secret changes: the secret is the hunk's leading context.
		fs.writeFileSync(path.join(dir, "context.env"), `top\nmore\nmiddle\n${secret}\nnew-end\n`);
		fs.writeFileSync(path.join(dir, "single.txt"), "one\nsolo-token-value\n");
		fs.writeFileSync(path.join(dir, "split.env"), `${secret}\n`);

		const state = await collectWorkspaceState(dir, undefined, redact);
		if (state.kind !== "git") throw new Error(`expected git state, got ${state.kind}`);
		// What the critic receives and what is stored are this state, JSON-encoded.
		for (const shown of [state.diff, JSON.stringify(state)]) {
			for (const line of secret.split("\n")) expect(shown).not.toContain(line);
			expect(shown).not.toContain("solo-token-value");
		}
		expect(state.diff.split(WITHHELD_HUNK_LINE)).toHaveLength(5);
		for (const file of ["added.env", "removed.env", "context.env", "single.txt", "split.env"]) {
			expect(state.diff).toContain(`diff --git a/${file} b/${file}`);
		}
		// A secret on one line is masked in place; its hunk stays readable.
		expect(state.diff).toContain("+#GJC1_");
		expect(state.diff).toContain(" one");
	});

	itInertGit("withholds a secret that ends in a line break, in a new, deleted, or appended-to file", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-trailing-"));
		tempDirs.push(dir);
		const run = (...args: string[]) => {
			const result = Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
				cwd: dir,
			});
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		// A YAML block scalar keeps one trailing line break, as a PEM key in secrets.yml would.
		const key = "-----BEGIN KEY-----\nAAAAkeybody\n-----END KEY-----\n";
		// Unlike `key` on every line, so git shows a deletion and an addition, not a rename.
		const oldKey = "old header\nBBBBoldbody\nold footer\n";
		const obfuscator = createSecretObfuscator([
			{ type: "plain", content: key },
			{ type: "plain", content: oldKey },
			{ type: "plain", content: "tail-token-value\n" },
		]);
		run("init", "-q");
		fs.writeFileSync(path.join(dir, "gone.pem"), oldKey);
		fs.writeFileSync(path.join(dir, "notes.txt"), "start\n");
		run("add", ".");
		run("commit", "-q", "-m", "init");
		fs.writeFileSync(path.join(dir, "new.pem"), key);
		run("add", "new.pem");
		fs.rmSync(path.join(dir, "gone.pem"));
		fs.writeFileSync(path.join(dir, "notes.txt"), "start\ntail-token-value\n");
		const state = await collectWorkspaceState(dir, undefined, text => obfuscator.obfuscate(text));
		if (state.kind !== "git") throw new Error(`expected git state, got ${state.kind}`);
		for (const shown of [state.diff, JSON.stringify(state)]) {
			expect(shown).not.toContain("AAAAkeybody");
			expect(shown).not.toContain("BBBBoldbody");
			expect(shown).not.toContain("tail-token-value");
		}
		expect(state.diff.split(WITHHELD_HUNK_LINE)).toHaveLength(4);
	});

	itInertGit("parses the diff whatever the repository's color or blank-line settings say", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-diffcfg-"));
		tempDirs.push(dir);
		const run = (...args: string[]) => {
			const result = Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
				cwd: dir,
			});
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		const secret = "first-secret-line\nsecond-secret-line";
		const obfuscator = createSecretObfuscator([{ type: "plain", content: secret }]);
		run("init", "-q");
		run("config", "color.ui", "always");
		run("config", "color.diff", "always");
		run("config", "diff.suppressBlankEmpty", "true");
		fs.writeFileSync(path.join(dir, "a.txt"), "one\n\ntwo\n");
		run("add", ".");
		run("commit", "-q", "-m", "init");
		// The secret comes after an empty context line.
		fs.writeFileSync(path.join(dir, "a.txt"), `one\n\ntwo\n${secret}\n`);
		const state = await collectWorkspaceState(dir, undefined, text => obfuscator.obfuscate(text));
		if (state.kind !== "git") throw new Error(`expected git state, got ${state.kind}`);
		expect(state.diff).not.toContain("\u001b[");
		expect(state.diff).not.toContain("first-secret-line");
		expect(state.diff).not.toContain("second-secret-line");
		expect(state.diff).toContain(WITHHELD_HUNK_LINE);
	});

	it.each([
		"start\\nend",
		"start\nend",
		"start[^x]+end",
		"/start.*end/s",
		"start\\x0aend",
	])("withholds direct SDK diffs for possible cross-line regex %s", content => {
		const redact = createSecretObfuscator([{ type: "regex", content }]).createGitRedactor();
		const result = redactUnifiedDiff("@@ -0,0 +1 @@\n+end\n", redact);
		expect(result).toContain("Git diff withheld");
		expect(result).not.toContain("+end");
	});

	it.each([
		"^(a+)+$",
		"a*a*a*b",
		"(a|aa)+$",
		"a{1,10}",
		"a?",
		"a.b",
		"^$",
	])("never runs unbounded workspace regex %s on repository data", async content => {
		const dir = repo();
		const obfuscator = createSecretObfuscator([{ type: "regex", content }]);
		const mask = vi.spyOn(obfuscator, "obfuscate");
		const redact = obfuscator.createGitRedactor();
		const line = "aaaa!";
		expect(redactUnifiedDiff(`@@ -0,0 +1 @@\n+${line}\n`, redact)).toContain("Git diff withheld");
		expect(await collectWorkspaceState(dir, undefined, redact)).toMatchObject({
			kind: "git_error",
			message: expect.stringContaining("Git evidence withheld"),
		});
		expect(mask).not.toHaveBeenCalled();
	});

	itInertGit("does not acquire staged or unstaged diff bodies for ambiguous regexes before first commit", async () => {
		const dir = repo();
		await Bun.write(path.join(dir, "partial.txt"), "fragment\n");
		gitIn(dir, "add", "partial.txt");
		await Bun.write(path.join(dir, "partial.txt"), "different\n");
		const redact = createSecretObfuscator([{ type: "regex", content: "prefix\\s+fragment" }]).createGitRedactor();
		const diff = vi.spyOn(gitModule, "diff");
		try {
			const state = await collectWorkspaceState(dir, undefined, redact);
			expect(state).toMatchObject({
				kind: "git_error",
				message: expect.stringContaining("Git evidence withheld"),
			});
			expect(diff).not.toHaveBeenCalled();
		} finally {
			diff.mockRestore();
		}
	});

	itInertGit("masks anchored directory names and Git links without broadening transcript matches", async () => {
		const secret = "canary-secret";
		const cwd = path.join(repo(), secret);
		fs.mkdirSync(cwd);
		gitIn(cwd, "init", "-q");
		commit(cwd);
		const oid = gitIn(cwd, "rev-parse", "HEAD").trim();
		gitIn(cwd, "update-index", "--add", "--cacheinfo", `160000,${oid},lib/${secret}`);
		const obfuscator = createSecretObfuscator([{ type: "regex", content: `^${secret}$`, mode: "replace" }]);
		expect(obfuscator.obfuscate(cwd)).toBe(cwd);
		const { bundle } = await collectEvidenceBundle({
			sessionId: "sdk",
			cwd,
			entries: [],
			images: { save: async () => "unused", load: async () => undefined },
			redact: text => obfuscator.obfuscate(text),
			redactGit: obfuscator.createGitRedactor(),
		});
		if (bundle.workspace?.kind !== "git") throw new Error("Expected usable Git evidence");
		expect(bundle.workspace.excludedSubmodules).toHaveLength(1);
		expect(JSON.stringify(bundle)).not.toContain(secret);
	});

	itInertGit("omits partial credentials when the SDK receives only a transcript redactor", async () => {
		const cwd = repo();
		const file = path.join(cwd, "sample.txt");
		const secret = "start\nfirst\nprivate-fragment\nlast\nend";
		await Bun.write(file, `${secret}\nold\n`);
		gitIn(cwd, "add", "sample.txt");
		gitIn(cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
		await Bun.write(file, `${secret}\nnew\n`);
		const raw = Bun.spawnSync(["git", "diff", "HEAD"], { cwd }).stdout.toString();
		expect(raw).toContain("private-fragment");
		expect(raw).not.toContain(" start\n");
		const { bundle } = await collectEvidenceBundle({
			sessionId: "sdk",
			cwd,
			entries: [],
			images: { save: async () => "unused", load: async () => undefined },
			redact: text => text.replaceAll(secret, "[masked]"),
		});
		expect(JSON.stringify(bundle)).not.toContain("private-fragment");
		expect(bundle.workspace).toMatchObject({
			kind: "git_error",
			message: expect.stringContaining("Git evidence withheld"),
		});
	});

	it("withholds a hunk whose body ends before its line counts", () => {
		const diff = ["@@ -1,3 +1,3 @@", " one", "+two", "diff --git a/b b/b", ""].join("\n");
		expect(redactUnifiedDiff(diff, text => text)).toBe(
			["@@ -1,3 +1,3 @@", WITHHELD_HUNK_LINE, "diff --git a/b b/b", ""].join("\n"),
		);
	});

	it("omits potentially truncated hunk labels but preserves ordinary lines and no-newline markers", () => {
		const redact = (text: string) => text.replaceAll("needle", "#MASK#");
		const diff = [
			"diff --git a/a.txt b/a.txt",
			"--- a/a.txt",
			"+++ b/a.txt",
			"@@ -1,2 +1,2 @@ section needle",
			" keep",
			"-needle old",
			"\\ No newline at end of file",
			"+new",
			"\\ No newline at end of file",
			"@@ -9 +9 @@",
			"-x",
			"+y",
			"",
		].join("\n");
		expect(redactUnifiedDiff(diff, redact)).toBe(diff.replace(" section needle", "").replace("needle", "#MASK#"));
	});

	it.skipIf(process.platform === "win32" || skipInertGit)(
		"masks a configured secret in the recorded workspace paths, where JSON would escape its backslash",
		async () => {
			const base = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-path-secret-"));
			tempDirs.push(base);
			const secret = "team\\vault-7731";
			const dir = path.join(base, `${secret}-repo`);
			fs.mkdirSync(dir);
			expect(Bun.spawnSync(["git", "init", "-q"], { cwd: dir }).exitCode).toBe(0);
			const obfuscator = createSecretObfuscator([{ type: "plain", content: secret }]);
			const { bundle } = await collectEvidenceBundle({
				sessionId: "s1",
				cwd: dir,
				entries: [],
				images: { save: async () => "artifact" + "://0", load: async () => undefined },
				redact: text => obfuscator.obfuscate(text),
				redactGit: obfuscator.createGitRedactor(),
			});
			expect(bundle.workspace?.kind).toBe("git");
			const root = bundle.workspace?.kind === "git" ? bundle.workspace.root : "";
			for (const recorded of [bundle.cwd, root]) {
				expect(recorded).not.toContain(secret);
				expect(recorded).toContain("#GJC1_");
			}
			const encoded = JSON.stringify(bundle);
			expect(encoded).not.toContain(secret);
			expect(encoded).not.toContain(JSON.stringify(secret).slice(1, -1));
		},
	);

	function repo(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
		tempDirs.push(dir);
		expect(Bun.spawnSync(["git", "init", "-q"], { cwd: dir }).exitCode).toBe(0);
		return dir;
	}

	function commit(dir: string): void {
		fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
		for (const args of [
			["add", "a.txt"],
			["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"],
		]) {
			expect(Bun.spawnSync(["git", ...args], { cwd: dir }).exitCode).toBe(0);
		}
	}

	function gitIn(dir: string, ...args: string[]): string {
		const result = Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
			cwd: dir,
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString();
	}

	itInertGit(
		"keeps small workspace evidence when ordinary index records exceed the stream budget",
		async () => {
			const dir = repo();
			commit(dir);
			const oid = gitIn(dir, "rev-parse", "HEAD").trim();
			const blob = gitIn(dir, "rev-parse", "HEAD:a.txt").trim();
			const rows = Array.from({ length: 10000 }, (_, i) => `100644 ${blob}\tgroup/${"x".repeat(170)}${i}\n`);
			rows.push(`160000 ${oid}\tz-sub\n`);
			const stdin = rows.join("");
			expect(stdin.length).toBeGreaterThan(2 * 1024 * 1024);
			const update = Bun.spawnSync(["git", "update-index", "--index-info"], { cwd: dir, stdin: Buffer.from(stdin) });
			expect(update.exitCode, update.stderr.toString()).toBe(0);
			gitIn(dir, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "large index");
			const paths = rows.map(row => row.split("\t")[1]).join("");
			const skip = Bun.spawnSync(["git", "update-index", "--skip-worktree", "--stdin"], {
				cwd: dir,
				stdin: Buffer.from(paths),
			});
			expect(skip.exitCode, skip.stderr.toString()).toBe(0);
			expect(await collectWorkspaceState(dir)).toMatchObject({
				kind: "git",
				diff: "",
				status: "",
				excludedSubmodules: ["z-sub"],
			});
		},
		30000,
	);

	itInertGit("refuses oversized Git diff stdout without capping non-inert reads", async () => {
		const dir = repo();
		commit(dir);
		fs.writeFileSync(path.join(dir, "a.txt"), `evidence line ${"x".repeat(520)}\n`.repeat(4096));

		const fullDiff = await gitModule.diff(dir, { base: "HEAD", files: ["."] });
		expect(Buffer.byteLength(fullDiff)).toBeGreaterThan(2 * 1024 * 1024);
		expect(fullDiff).toContain("+evidence line ");
		expect(await collectWorkspaceState(dir)).toEqual({
			kind: "git_error",
			message: expect.stringContaining("Git output exceeded"),
		});
	});

	function addWorktree(main: string): { worktree: string; gitDir: string } {
		const worktree = `${main}-wt`;
		tempDirs.push(worktree);
		gitIn(main, "worktree", "add", "-q", worktree);
		return { worktree, gitDir: gitIn(worktree, "rev-parse", "--absolute-git-dir").trim() };
	}

	function tempDirSupportsCaseAliases(): boolean {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-case-"));
		try {
			fs.mkdirSync(path.join(dir, "Worktree"));
			return fs.existsSync(path.join(dir, "worktree"));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	const caseAliases = !skipInertGit && tempDirSupportsCaseAliases();
	it.skipIf(!caseAliases)("collects linked worktree evidence with alternate-case cwd or backlink paths", async () => {
		const main = repo();
		commit(main);
		const { worktree, gitDir } = addWorktree(main);
		const alternate = path.join(path.dirname(worktree), path.basename(worktree).toUpperCase());
		await Bun.write(path.join(worktree, "a.txt"), "worktree change\n");
		const dirty = {
			kind: "git",
			status: expect.stringContaining(" M a.txt"),
			diff: expect.stringContaining("+worktree change"),
		};
		// Keep Git's original backlink when opening the worktree through its alternate casing.
		expect(await collectWorkspaceState(alternate)).toMatchObject(dirty);
		// Conversely, keep the original cwd spelling and vary only the backlink.
		await Bun.write(path.join(gitDir, "gitdir"), `${path.join(alternate, ".git")}\n`);
		expect(await collectWorkspaceState(worktree)).toMatchObject(dirty);
	});

	itInertGit("refuses a linked worktree backlink to a different .git file", async () => {
		const main = repo();
		commit(main);
		const { worktree, gitDir } = addWorktree(main);
		expect(await collectWorkspaceState(worktree)).toMatchObject({ kind: "git" });
		// On case-sensitive filesystems, even paths that differ only in case can name different files.
		const sibling = caseAliases
			? `${worktree}-other`
			: path.join(path.dirname(worktree), path.basename(worktree).toUpperCase());
		const otherDotGit = path.join(sibling, ".git");
		tempDirs.push(sibling);
		await fsPromises.mkdir(sibling);
		await fsPromises.copyFile(path.join(worktree, ".git"), otherDotGit);
		await Bun.write(path.join(gitDir, "gitdir"), `${otherDotGit}\n`);
		expect(await collectWorkspaceState(worktree)).toEqual({
			kind: "git_error",
			message: expect.stringContaining("does not have a linked worktree back-reference"),
		});
	});

	// These fixtures use POSIX symlinks, including literal //host paths.
	describe.skipIf(process.platform === "win32")("git metadata preflight", () => {
		/** Each case must fail closed before the repository is resolved, without touching any share. */
		async function refused(dir: string, reason = "network or device path", untouched = ["attacker"]): Promise<void> {
			const lstat = vi.spyOn(fsPromises, "lstat");
			const stat = vi.spyOn(fsPromises, "stat");
			const readFile = vi.spyOn(fsPromises, "readFile");
			const readdir = vi.spyOn(fsPromises, "readdir");
			const resolve = vi.spyOn(gitModule.repo, "resolve");
			const head = vi.spyOn(gitModule.head, "sha");
			const status = vi.spyOn(gitModule, "status");
			const diff = vi.spyOn(gitModule, "diff");
			try {
				const state = await collectWorkspaceState(dir);
				expect(state).toEqual({ kind: "git_error", message: expect.stringContaining(reason) });
				for (const spy of [resolve, head, status, diff]) expect(spy).not.toHaveBeenCalled();
				for (const spy of [lstat, stat, readFile, readdir]) expect(statCallsUnder(spy, untouched)).toEqual([]);
			} finally {
				vi.restoreAllMocks();
			}
		}
		/** A nested `.git` git would probe: refused after the repository resolves, before git reads the working tree. */
		async function refusedBeforeGitRuns(dir: string, reason = "network or device path"): Promise<void> {
			const lstat = vi.spyOn(fsPromises, "lstat");
			const stat = vi.spyOn(fsPromises, "stat");
			const readFile = vi.spyOn(fsPromises, "readFile");
			const readdir = vi.spyOn(fsPromises, "readdir");
			const head = vi.spyOn(gitModule.head, "sha");
			const status = vi.spyOn(gitModule, "status");
			const diff = vi.spyOn(gitModule, "diff");
			try {
				const state = await collectWorkspaceState(dir);
				expect(state).toEqual({ kind: "git_error", message: expect.stringContaining(reason) });
				for (const spy of [head, status, diff]) expect(spy).not.toHaveBeenCalled();
				for (const spy of [lstat, stat, readFile, readdir]) expect(statCallsUnder(spy, ["attacker"])).toEqual([]);
			} finally {
				vi.restoreAllMocks();
			}
		}
		it("refuses a .git symlink to a share", async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
			tempDirs.push(dir);
			// A `.git` symlink to `\\host\share` looks like this on POSIX test hosts.
			fs.symlinkSync("//attacker/share/repo.git", path.join(dir, ".git"));
			await refused(dir);
		});

		it("refuses a gitdir file naming a share, from a subdirectory too", async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
			tempDirs.push(dir);
			fs.writeFileSync(path.join(dir, ".git"), "gitdir: //attacker/share/worktrees/wt\n");
			fs.mkdirSync(path.join(dir, "src"));
			await refused(path.join(dir, "src"));
		});

		it("refuses a commondir, an object alternate, or a metadata entry that leads to a share", async () => {
			const common = repo();
			fs.writeFileSync(path.join(common, ".git", "commondir"), "//attacker/share/common\n");
			await refused(common);

			const alternate = repo();
			fs.mkdirSync(path.join(alternate, ".git", "objects", "info"), { recursive: true });
			fs.writeFileSync(
				path.join(alternate, ".git", "objects", "info", "alternates"),
				"# shared objects\n//attacker/share/objects\n",
			);
			await refused(alternate, "uses git object alternates");

			const index = repo();
			fs.symlinkSync("//attacker/share/index", path.join(index, ".git", "index"));
			await refused(index);
		});

		it("refuses a link to a share at any depth below refs or objects", async () => {
			// The loose ref HEAD names (read by the resolver and by git).
			const ref = repo();
			fs.writeFileSync(path.join(ref, ".git", "HEAD"), "ref: refs/heads/probe\n");
			fs.symlinkSync("//attacker/share/probe", path.join(ref, ".git", "refs", "heads", "probe"));
			await refused(ref);

			const heads = repo();
			fs.writeFileSync(path.join(heads, ".git", "HEAD"), "ref: refs/heads/probe\n");
			fs.rmSync(path.join(heads, ".git", "refs", "heads"), { recursive: true });
			fs.symlinkSync("//attacker/share/heads", path.join(heads, ".git", "refs", "heads"));
			await refused(heads);

			const pack = repo();
			fs.rmSync(path.join(pack, ".git", "objects", "pack"), { recursive: true });
			fs.symlinkSync("//attacker/share/pack", path.join(pack, ".git", "objects", "pack"));
			await refused(pack);

			const loose = repo();
			fs.mkdirSync(path.join(loose, ".git", "objects", "ab"));
			fs.symlinkSync("//attacker/share/object", path.join(loose, ".git", "objects", "ab", "cdef"));
			await refused(loose);

			// A local link is followed, and what it leads to is checked too.
			const nested = repo();
			const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-tags-"));
			tempDirs.push(elsewhere);
			fs.symlinkSync("//attacker/share/v1", path.join(elsewhere, "v1"));
			fs.rmSync(path.join(nested, ".git", "refs", "tags"), { recursive: true });
			fs.symlinkSync(elsewhere, path.join(nested, ".git", "refs", "tags"));
			await refused(nested);
		});

		it("checks Linux bind mount IDs even when the metadata device matches", async () => {
			const root = fs.realpathSync(repo());
			const config = path.join(root, ".git", "config");
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			const realReadFile = fsPromises.readFile;
			let table = `1 0 8:1 / / rw - ext4 /dev/root rw\n2 1 8:1 / ${root} rw - ext4 /dev/root rw\n`;
			const reader = vi.spyOn(fsPromises, "readFile").mockImplementation((async (
				...args: Parameters<typeof realReadFile>
			) => {
				if (args[0] === "/proc/self/mountinfo") return table;
				return realReadFile(...args);
			}) as typeof realReadFile);
			const configRead = vi.spyOn(gitModule.config, "entriesOfFile");
			try {
				Object.defineProperty(process, "platform", { value: "linux" });
				await assertLocalGitMetadata(root);
				expect(configRead).toHaveBeenCalled();
				configRead.mockClear();
				table += `3 2 8:1 /elsewhere ${config} rw - ext4 /dev/root rw\n`;
				await expect(assertLocalGitMetadata(root)).rejects.toThrow("filesystem mount");
				expect(configRead).not.toHaveBeenCalled();
			} finally {
				if (platform) Object.defineProperty(process, "platform", platform);
				reader.mockRestore();
				configRead.mockRestore();
			}
		});

		it.each([
			"ENOENT",
			"EACCES",
			"malformed",
		])("refuses Linux mountinfo %s before inspecting Git metadata", async fault => {
			const dir = fs.realpathSync(repo());
			const metadata = path.join(dir, ".git");
			const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
			const realReadFile = fsPromises.readFile;
			const readFile = vi.spyOn(fsPromises, "readFile").mockImplementation((async (
				...args: Parameters<typeof realReadFile>
			) => {
				if (args[0] !== "/proc/self/mountinfo") return realReadFile(...args);
				if (fault === "malformed") return "1 0 8:1 / / rw - ext4 /dev/root rw\ninvalid mount record\n";
				throw Object.assign(new Error(`mountinfo read failed: ${fault}`), { code: fault });
			}) as typeof realReadFile);
			const lstat = vi.spyOn(fsPromises, "lstat");
			const spawn = vi.spyOn(Bun, "spawn");
			try {
				Object.defineProperty(process, "platform", { value: "linux" });
				expect(await collectWorkspaceState(dir)).toEqual({
					kind: "git_error",
					message: expect.stringContaining("mount identity"),
				});
				expect(readFile).toHaveBeenCalledWith("/proc/self/mountinfo", "utf8");
				expect(statCallsUnder(lstat, [metadata])).toEqual([]);
				expect(statCallsUnder(readFile, [metadata])).toEqual([]);
				expect(spawn).not.toHaveBeenCalled();
			} finally {
				Object.defineProperty(process, "platform", platform);
				readFile.mockRestore();
				lstat.mockRestore();
				spawn.mockRestore();
			}
		});

		it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
			"refuses a foreign POSIX filesystem before reading metadata through a direct or nested ref alias",
			async () => {
				const dir = fs.realpathSync(repo());
				const device = fs.statSync(dir).dev;
				const candidates = process.platform === "linux" ? ["/dev", "/dev/shm", "/proc"] : ["/dev"];
				const mount = candidates.find(candidate => {
					const entry = fs.statSync(candidate, { throwIfNoEntry: false });
					return entry?.isDirectory() && entry.dev !== device;
				});
				if (!mount) throw new Error("expected a directory on a different device from the temporary repository");
				const foreign = fs.realpathSync(mount);

				const tags = path.join(dir, ".git", "refs", "tags");
				const local = `${dir}-tags`;
				tempDirs.push(local);
				fs.mkdirSync(local);
				expect(fs.statSync(local).dev).toBe(device);
				fs.rmSync(tags, { recursive: true });

				async function expectRefused(...foreignAliases: string[]): Promise<void> {
					// Allow a stat at the mount boundary, but never allow an actual contents read.
					const blocked = [foreign, ...foreignAliases];
					const attemptedReads: string[] = [];
					const guardContents = (target: unknown) => {
						const name = String(target);
						if (blocked.some(root => name === root || name.startsWith(`${root}${path.sep}`))) {
							attemptedReads.push(name);
							throw new Error(`blocked test read of foreign Git metadata: ${name}`);
						}
					};
					const realReadFile = fsPromises.readFile;
					const realReaddir = fsPromises.readdir;
					const readFile = vi.spyOn(fsPromises, "readFile").mockImplementation((async (
						...args: Parameters<typeof realReadFile>
					) => {
						// Mount discovery itself reads this one kernel file, not through the metadata alias.
						if (process.platform !== "linux" || args[0] !== "/proc/self/mountinfo") guardContents(args[0]);
						return realReadFile(...args);
					}) as typeof realReadFile);
					const readdir = vi.spyOn(fsPromises, "readdir").mockImplementation((async (
						...args: Parameters<typeof realReaddir>
					) => {
						guardContents(args[0]);
						return realReaddir(...args);
					}) as typeof realReaddir);
					const status = vi
						.spyOn(gitModule, "status")
						.mockRejectedValue(new Error("blocked test Git status on foreign metadata"));
					try {
						const state = await collectWorkspaceState(dir);
						expect(attemptedReads).toEqual([]);
						expect(status).not.toHaveBeenCalled();
						expect(state).toEqual({
							kind: "git_error",
							message: expect.stringContaining("leaves the audited workspace filesystem mount"),
						});
					} finally {
						readFile.mockRestore();
						readdir.mockRestore();
						status.mockRestore();
					}
				}

				fs.symlinkSync(foreign, tags);
				await expectRefused(tags);

				fs.unlinkSync(tags);
				fs.symlinkSync(local, tags);
				const nested = path.join(local, "nested");
				const localTarget = path.join(local, "target");
				fs.mkdirSync(localTarget);
				fs.symlinkSync(localTarget, nested);
				expect(await assertLocalGitMetadata(dir)).toBe(dir);

				fs.unlinkSync(nested);
				fs.symlinkSync(foreign, nested);
				await expectRefused(nested, path.join(tags, "nested"));
			},
		);

		itInertGit(
			"follows a `..` inside a link's contents from where the link before it led, not lexically",
			async () => {
				for (const relative of [false, true]) {
					const dir = repo();
					const out = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-out-"));
					tempDirs.push(out);
					// Read lexically, `<out>/jump/../probe` is the local `<out>/probe`; the kernel goes through `jump` first.
					fs.writeFileSync(path.join(out, "probe"), "0123456789012345678901234567890123456789\n");
					fs.symlinkSync("//attacker/share/deep", path.join(out, "jump"));
					fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/probe\n");
					const heads = path.join(dir, ".git", "refs", "heads");
					const contents = `${relative ? path.relative(heads, out) : out}/jump/../probe`;
					fs.symlinkSync(contents, path.join(heads, "probe"));
					await refused(dir);
				}

				// A missing directory, or a regular file, before a `..`: nothing past it can be followed, so it is refused.
				for (const contents of [
					(out: string) => `${out}/missing/../jump/probe`,
					(out: string) => `${out}/dangling/../jump/probe`,
					(out: string) => `${out}/file/x/../../jump/probe`,
				]) {
					const dir = repo();
					const out = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-out-"));
					tempDirs.push(out);
					fs.symlinkSync("//attacker/share/deep", path.join(out, "jump"));
					fs.symlinkSync(path.join(out, "nowhere"), path.join(out, "dangling"));
					fs.writeFileSync(path.join(out, "file"), "");
					fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/probe\n");
					fs.symlinkSync(contents(out), path.join(dir, ".git", "refs", "heads", "probe"));
					await refused(dir, "climbs out of a missing directory");
				}

				// A local `a/../b` link still leads where the kernel takes it.
				const local = repo();
				fs.writeFileSync(path.join(local, "a.txt"), "hello\n");
				const tags = path.join(local, ".git", "refs", "tags");
				fs.mkdirSync(path.join(tags, "a"));
				fs.mkdirSync(path.join(tags, "b"));
				fs.symlinkSync("a/../b", path.join(tags, "c"));
				expect(await collectWorkspaceState(local)).toMatchObject({ kind: "git" });
			},
		);

		it("refuses a HEAD ref name git would refuse, such as one that climbs out to a link to a share", async () => {
			for (const ref of [
				"../escape/probe",
				"refs/../x",
				"heads/main",
				"refs//x",
				"refs/./x",
				"refs\\heads\\x",
				"/abs/refs/x",
			]) {
				const dir = repo();
				fs.writeFileSync(path.join(dir, ".git", "HEAD"), `ref: ${ref}\n`);
				fs.symlinkSync("//attacker/share", path.join(dir, "escape"));
				await refused(dir, "names a ref git would refuse");
			}
		});

		itInertGit("refuses a commondir the repository resolver reads through a link as another directory", async () => {
			const main = repo();
			commit(main);
			const worktree = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-wt-")), "wt");
			tempDirs.push(path.dirname(worktree));
			expect(Bun.spawnSync(["git", "worktree", "add", "-q", worktree], { cwd: main }).exitCode).toBe(0);
			// The gitdir is reached through a link: git resolves `../..` from where it leads, the resolver from its name.
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
			tempDirs.push(dir);
			fs.mkdirSync(path.join(dir, "a"));
			fs.symlinkSync(path.join(main, ".git", "worktrees", "wt"), path.join(dir, "a", "wt"));
			fs.writeFileSync(path.join(dir, ".git"), "gitdir: a/wt\n");
			await refused(dir, "names another directory for the repository resolver than for git");

			// The worktree git made itself is read.
			expect(await collectWorkspaceState(worktree)).toMatchObject({ kind: "git" });
		});

		it("reads a stored `link/..` from where the link leads, as git does, and as the resolver reads it", async () => {
			// Git reads `<o>/meta` (`l` leads to `<o>/x`), which links to a share; the resolver would read `<dir>/meta`.
			const physical = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
			tempDirs.push(physical);
			const outside = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-o-"));
			tempDirs.push(outside);
			fs.mkdirSync(path.join(outside, "x"));
			fs.symlinkSync("//attacker/share/meta", path.join(outside, "meta"));
			fs.symlinkSync(path.join(outside, "x"), path.join(physical, "l"));
			expect(Bun.spawnSync(["git", "init", "-q", "--bare", path.join(physical, "meta")]).exitCode).toBe(0);
			fs.writeFileSync(path.join(physical, ".git"), "gitdir: l/../meta\n");
			await refused(physical);

			// The other way round: git reads a local `<o>/meta`, the resolver `<dir>/meta`, a link to a share.
			const logical = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
			tempDirs.push(logical);
			const other = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-o-"));
			tempDirs.push(other);
			fs.mkdirSync(path.join(other, "x"));
			expect(Bun.spawnSync(["git", "init", "-q", "--bare", path.join(other, "meta")]).exitCode).toBe(0);
			fs.symlinkSync(path.join(other, "x"), path.join(logical, "l"));
			fs.symlinkSync("//attacker/share/meta", path.join(logical, "meta"));
			fs.writeFileSync(path.join(logical, ".git"), "gitdir: l/../meta\n");
			await refused(logical);
		});

		it("refuses a nested repository in the working tree whose .git leads to a share", async () => {
			// An untracked directory holding a gitdir file: git status probes it for a nested repository.
			const pointer = repo();
			fs.mkdirSync(path.join(pointer, "x"));
			fs.writeFileSync(path.join(pointer, "x", ".git"), "gitdir: //attacker/share/repo\n");
			await refusedBeforeGitRuns(pointer);

			const linked = repo();
			fs.mkdirSync(path.join(linked, "deep", "y"), { recursive: true });
			fs.symlinkSync("//attacker/share/repo.git", path.join(linked, "deep", "y", ".git"));
			await refusedBeforeGitRuns(linked);

			// A nested repository (or a submodule checkout) whose refs link to a share: git resolves its HEAD.
			const nested = repo();
			const inner = path.join(nested, "sub");
			fs.mkdirSync(inner);
			expect(Bun.spawnSync(["git", "init", "-q"], { cwd: inner }).exitCode).toBe(0);
			fs.writeFileSync(path.join(inner, ".git", "HEAD"), "ref: refs/heads/probe\n");
			fs.symlinkSync("//attacker/share/probe", path.join(inner, ".git", "refs", "heads", "probe"));
			await refusedBeforeGitRuns(nested);
		});

		it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
			"refuses a nested .git in a working tree directory that cannot be listed",
			async () => {
				const dir = repo();
				const hidden = path.join(dir, "hidden");
				fs.mkdirSync(hidden);
				fs.writeFileSync(path.join(hidden, ".git"), "gitdir: //attacker/share/repo\n");
				fs.chmodSync(hidden, 0o311);
				try {
					await refusedBeforeGitRuns(dir);
				} finally {
					fs.chmodSync(hidden, 0o755);
				}
			},
		);

		it("refuses a nested .git spelled in another case on a case-insensitive volume", async () => {
			const dir = repo();
			fs.writeFileSync(path.join(dir, "CaseProbe"), "");
			const insensitive = fs.existsSync(path.join(dir, "caseprobe"));
			fs.rmSync(path.join(dir, "CaseProbe"));
			if (!insensitive) return;
			fs.mkdirSync(path.join(dir, "x"));
			fs.writeFileSync(path.join(dir, "x", ".GIT"), "gitdir: //attacker/share/repo\n");
			await refusedBeforeGitRuns(dir);
		});

		it.skipIf(process.platform === "win32" || process.getuid?.() === 0 || skipInertGit)(
			"reads a working tree with a directory git cannot search, as git does",
			async () => {
				const dir = repo();
				commit(dir);
				const locked = path.join(dir, "pgdata");
				fs.mkdirSync(locked);
				fs.chmodSync(locked, 0o000);
				try {
					expect(await collectWorkspaceState(dir)).toMatchObject({ kind: "git" });
				} finally {
					fs.chmodSync(locked, 0o755);
				}
			},
		);

		it("on Windows, walks into a directory link as git walks into a junction, refusing a nested .git behind it", async () => {
			const platform = Object.getOwnPropertyDescriptor(process, "platform");
			Object.defineProperty(process, "platform", { value: "win32" });
			try {
				const dir = repo();
				const nested = path.join(dir, "nested");
				fs.mkdirSync(nested);
				fs.writeFileSync(path.join(nested, ".git"), "gitdir: //attacker/share/repo\n");
				fs.symlinkSync(nested, path.join(dir, "j"));
				await refusedBeforeGitRuns(dir);

				// A link cycle ends, and a link to a share is refused before it is opened.
				const cycle = repo();
				fs.mkdirSync(path.join(cycle, "a"));
				fs.symlinkSync(cycle, path.join(cycle, "a", "up"));
				fs.symlinkSync(path.join(cycle, "a"), path.join(cycle, "side"));
				await assertNestedGitStaysLocal(cycle);
				const share = repo();
				fs.symlinkSync("//attacker/share/dir", path.join(share, "j"));
				await refusedBeforeGitRuns(share);
			} finally {
				if (platform) Object.defineProperty(process, "platform", platform);
			}
		});

		itInertGit(
			"reads a working tree that holds local nested repositories, and never follows a link out of it",
			async () => {
				const dir = repo();
				commit(dir);
				const inner = path.join(dir, "vendor", "lib");
				fs.mkdirSync(inner, { recursive: true });
				expect(Bun.spawnSync(["git", "init", "-q"], { cwd: inner }).exitCode).toBe(0);
				commit(inner);
				// A working tree link to a directory whose `.git` leads to a share: git does not follow it.
				const outside = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-out-"));
				tempDirs.push(outside);
				fs.writeFileSync(path.join(outside, ".git"), "gitdir: //attacker/share/repo\n");
				fs.symlinkSync(outside, path.join(dir, "linked"));
				const state = await collectWorkspaceState(dir);
				expect(state).toMatchObject({ kind: "git", status: expect.stringContaining("vendor/") });
			},
		);

		it("refuses a stored path git reads with a leading or trailing space", async () => {
			const leading = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
			tempDirs.push(leading);
			// Git opens ` meta`, the resolver opens `meta`.
			fs.symlinkSync("//attacker/share/meta", path.join(leading, " meta"));
			fs.writeFileSync(path.join(leading, ".git"), "gitdir:  meta\n");
			await refused(leading, "starts or ends with whitespace");

			const trailing = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
			tempDirs.push(trailing);
			fs.symlinkSync("//attacker/share/meta", path.join(trailing, "meta "));
			fs.writeFileSync(path.join(trailing, ".git"), `gitdir: ${path.join(trailing, "meta")} \n`);
			await refused(trailing, "starts or ends with whitespace");

			const common = repo();
			fs.writeFileSync(path.join(common, ".git", "commondir"), " common\n");
			await refused(common, "starts or ends with whitespace");
		});

		itInertGit(
			"reads a repository whose metadata links stay local, including a link back up the git dir",
			async () => {
				const dir = repo();
				fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
				const tags = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-tags-"));
				tempDirs.push(tags);
				fs.rmSync(path.join(dir, ".git", "refs", "tags"), { recursive: true });
				fs.symlinkSync(tags, path.join(dir, ".git", "refs", "tags"));
				fs.symlinkSync("..", path.join(dir, ".git", "refs", "loop"));
				const state = await collectWorkspaceState(dir);
				expect(state).toMatchObject({ kind: "git", status: expect.stringContaining("a.txt") });
			},
		);

		it("refuses a metadata file that is itself a link to a share, and a quoted alternate", async () => {
			const common = repo();
			fs.symlinkSync("//attacker/share/commondir", path.join(common, ".git", "commondir"));
			await refused(common);

			const info = repo();
			fs.rmSync(path.join(info, ".git", "objects", "info"), { recursive: true, force: true });
			fs.symlinkSync("//attacker/share/info", path.join(info, ".git", "objects", "info"));
			await refused(info);

			const quoted = repo();
			fs.mkdirSync(path.join(quoted, ".git", "objects", "info"), { recursive: true });
			fs.writeFileSync(path.join(quoted, ".git", "objects", "info", "alternates"), '"//attacker/share/objects"\n');
			await refused(quoted, "uses git object alternates");
		});

		it("reads a gitdir pointer with the resolver's grammar", async () => {
			for (const pointer of [
				"GITDIR: //attacker/share/x\n",
				"  gitdir: //attacker/share/x\n",
				"\ufeffgitdir: //attacker/share/x",
			]) {
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
				tempDirs.push(dir);
				fs.writeFileSync(path.join(dir, ".git"), pointer);
				await refused(dir);
			}
		});

		it("reads a .git file as git does, and resolves its pointer from the directory that holds it", async () => {
			// Under a valid outer repository, a pointer the resolver skips is still read by git.
			const outer = repo();
			const multiline = path.join(outer, "sub");
			fs.mkdirSync(multiline);
			fs.writeFileSync(path.join(multiline, ".git"), "gitdir: //attacker/share/repo\nmore\n");
			await refused(multiline);

			const linked = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
			tempDirs.push(linked);
			fs.mkdirSync(path.join(linked, "sub"));
			fs.writeFileSync(path.join(linked, "sub", "gf"), "gitdir: link/r\n");
			fs.symlinkSync(path.join(linked, "sub", "gf"), path.join(linked, ".git"));
			fs.symlinkSync("//attacker/share", path.join(linked, "link"));
			await refused(linked);
		});

		it("refuses a real shared clone without opening the alternate store or collecting diff or status", async () => {
			const sibling = repo();
			commit(sibling);
			const clone = `${sibling}-shared`;
			tempDirs.push(clone);
			gitIn(sibling, "clone", "--shared", "-q", sibling, clone);
			await refused(clone, "uses git object alternates", [path.join(path.basename(sibling), ".git", "objects")]);
		});

		itInertGit("reads a plain repository with an empty alternates file but refuses every nonempty file", async () => {
			const dir = repo();
			commit(dir);
			fs.writeFileSync(path.join(dir, "a.txt"), "changed\n");
			const alternates = path.join(dir, ".git", "objects", "info", "alternates");
			fs.writeFileSync(alternates, "");
			expect(await collectWorkspaceState(dir)).toMatchObject({
				kind: "git",
				status: expect.stringContaining(" M a.txt"),
				diff: expect.stringContaining("+changed"),
			});
			for (const content of ["# comment only\n", " \n", ".\n"]) {
				fs.writeFileSync(alternates, content);
				await refused(dir, "uses git object alternates");
			}
		});

		itInertGit("reads a regular index but refuses the same index symlinked outside the checkout", async () => {
			const dir = repo();
			commit(dir);
			fs.writeFileSync(path.join(dir, "a.txt"), "regular index change\n");
			expect(await collectWorkspaceState(dir)).toMatchObject({
				kind: "git",
				status: expect.stringContaining(" M a.txt"),
				diff: expect.stringContaining("+regular index change"),
			});
			const index = path.join(dir, ".git", "index");
			const external = `${dir}-index`;
			tempDirs.push(external);
			fs.renameSync(index, external);
			fs.symlinkSync(external, index);
			await refused(dir, "index is a link or not a regular file");
		});

		it("refuses a gitdir file naming a sibling repository even with core.worktree set back", async () => {
			const sibling = repo();
			commit(sibling);
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-pointer-"));
			tempDirs.push(dir);
			fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${path.join(sibling, ".git")}\n`);
			await refused(dir, "is not a submodule or linked worktree");
			gitIn(sibling, "config", "core.worktree", dir);
			await refused(dir, "is not a submodule or linked worktree");
			fs.rmSync(path.join(dir, ".git"));
			fs.symlinkSync(path.join(sibling, ".git"), path.join(dir, ".git"), "dir");
			await refused(dir, "links to another git directory");
		});

		it("refuses symlinks in place of or inside the repository's object store", async () => {
			const sibling = repo();
			commit(sibling);
			const dir = repo();
			const objects = path.join(dir, ".git", "objects");
			fs.symlinkSync(path.join(sibling, ".git", "objects", "pack"), path.join(objects, "ab"), "dir");
			await refused(dir, "is a link in the git object store");
			fs.rmSync(objects, { recursive: true });
			fs.symlinkSync(path.join(sibling, ".git", "objects"), objects, "dir");
			await refused(dir, "is a link or not a git object directory");
		});

		it("checks every .git up to the root, since discovery moves past one that does not resolve", async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-"));
			tempDirs.push(dir);
			fs.symlinkSync("//attacker/share/repo.git", path.join(dir, ".git"));
			const app = path.join(dir, "app");
			fs.mkdirSync(app);
			// The nearest `.git` dangles locally; the one above it leads to the share.
			fs.symlinkSync(path.join(dir, "missing-gitdir"), path.join(app, ".git"));
			await refused(app);
		});

		itInertGit("reads a worktree of a .bare repository discovered through the project's .git file", async () => {
			const source = repo();
			commit(source);
			const project = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-bare-project-"));
			tempDirs.push(project);
			gitIn(project, "clone", "--bare", "-q", source, ".bare");
			fs.writeFileSync(path.join(project, ".git"), "gitdir: ./.bare\n");
			const worktree = path.join(project, "main");
			gitIn(project, "worktree", "add", "-q", "--detach", worktree);
			fs.writeFileSync(path.join(worktree, "a.txt"), "bare-backed change\n");
			const expected = {
				kind: "git",
				status: expect.stringContaining(" M a.txt"),
				diff: expect.stringContaining("+bare-backed change"),
			};
			expect(await collectWorkspaceState(worktree)).toMatchObject(expected);
			// An unused ancestor .git must not block discovery of the valid linked worktree.
			fs.unlinkSync(path.join(project, ".git"));
			fs.mkdirSync(path.join(project, ".git"));
			expect(await collectWorkspaceState(worktree)).toMatchObject(expected);
		});

		itInertGit("reads a separate gitdir physically inside the checkout but refuses an external one", async () => {
			const parent = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-separate-"));
			tempDirs.push(parent);
			for (const location of ["inside", "outside"]) {
				const worktree = path.join(parent, location);
				fs.mkdirSync(worktree);
				const gitDir = path.join(location === "inside" ? worktree : parent, `${location}-metadata`);
				gitIn(worktree, "init", "-q", "--separate-git-dir", gitDir);
				commit(worktree);
				fs.writeFileSync(path.join(worktree, "a.txt"), `${location} change\n`);
				const state = await collectWorkspaceState(worktree);
				if (location === "inside") {
					expect(state).toMatchObject({
						kind: "git",
						status: expect.stringContaining(" M a.txt"),
						diff: expect.stringContaining("+inside change"),
					});
					gitIn(worktree, "config", "core.worktree", parent);
					await refused(worktree, "moves the working tree away from");
				} else {
					if (state.kind !== "git_error") throw new Error(`Expected git_error, got ${state.kind}`);
					expect(state.message).toContain(".git names a gitdir outside");
					expect(state.message).not.toContain(path.basename(gitDir));
				}
			}
		});

		itInertGit("collects status and diff for a linked worktree only with its own gitdir backlink", async () => {
			const main = repo();
			commit(main);
			const { worktree, gitDir } = addWorktree(main);
			fs.writeFileSync(path.join(worktree, "a.txt"), "two\n");
			expect(await collectWorkspaceState(worktree)).toMatchObject({
				kind: "git",
				status: expect.stringContaining(" M a.txt"),
				diff: expect.stringContaining("+two"),
			});
			const dotGit = path.join(worktree, ".git");
			const other = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-gitmeta-copy-"));
			tempDirs.push(other);
			fs.copyFileSync(dotGit, path.join(other, ".git"));
			await refused(other, "does not have a linked worktree back-reference");
			fs.rmSync(path.join(gitDir, "gitdir"));
			await refused(worktree, "does not have a linked worktree back-reference");
		});

		it("refuses a linked worktree whose commondir points at an unrelated repository", async () => {
			const main = repo();
			commit(main);
			const { worktree, gitDir } = addWorktree(main);
			const sibling = repo();
			commit(sibling);
			fs.writeFileSync(path.join(gitDir, "commondir"), `${path.join(sibling, ".git")}\n`);
			await refused(worktree, "does not have a linked worktree back-reference");
		});

		it("refuses nonempty object alternates in either a worktree gitdir or its commondir", async () => {
			const main = repo();
			commit(main);
			const { worktree, gitDir } = addWorktree(main);
			for (const metadata of [gitDir, path.join(main, ".git")]) {
				const info = path.join(metadata, "objects", "info");
				fs.mkdirSync(info, { recursive: true });
				const alternates = path.join(info, "alternates");
				fs.writeFileSync(alternates, "../../../objects\n");
				await refused(worktree, "uses git object alternates");
				fs.rmSync(alternates);
			}
		});

		it("refuses core.worktree redirects in both a linked worktree's config and common config", async () => {
			const main = repo();
			commit(main);
			const { worktree } = addWorktree(main);
			gitIn(main, "config", "extensions.worktreeConfig", "true");
			gitIn(worktree, "config", "--worktree", "core.worktree", main);
			await refused(worktree, "moves the working tree away from");
			gitIn(worktree, "config", "--worktree", "--unset", "core.worktree");
			gitIn(main, "config", "--local", "core.worktree", main);
			await refused(worktree, "moves the working tree away from");
		});

		itInertGit("collects a real submodule checkout only with its own local core.worktree backlink", async () => {
			const main = repo();
			commit(main);
			const source = repo();
			commit(source);
			const relative = path.join("nested", "sub");
			gitIn(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, relative);
			const submodule = path.join(main, relative);
			fs.writeFileSync(path.join(submodule, "a.txt"), "module change\n");
			expect(await collectWorkspaceState(submodule)).toMatchObject({
				kind: "git",
				status: expect.stringContaining(" M a.txt"),
				diff: expect.stringContaining("+module change"),
			});
			gitIn(submodule, "config", "--local", "core.worktree", source);
			await refused(submodule, "moves the working tree away from");
			const moduleDir = path.join(main, ".git", "modules", relative);
			gitIn(main, "config", "--file", path.join(moduleDir, "config"), "--unset", "core.worktree");
			gitIn(main, "config", "--file", path.join(moduleDir, "config.worktree"), "core.worktree", submodule);
			await refused(submodule, "has no core.worktree back-reference in its submodule config");
		});

		itInertGit("reads a sparse-checkout submodule only with the worktree config backlink", async () => {
			const main = repo();
			commit(main);
			const source = repo();
			commit(source);
			const submodule = addSubmodule(main, source, "sub");
			gitIn(submodule, "sparse-checkout", "set", "--cone", "x");
			expect(gitIn(submodule, "config", "--local", "--bool", "--get", "extensions.worktreeConfig").trim()).toBe(
				"true",
			);
			expect(gitIn(submodule, "config", "--worktree", "--get", "core.worktree").trim()).not.toBe("");
			fs.writeFileSync(path.join(submodule, "a.txt"), "sparse change\n");
			expect(await collectWorkspaceState(submodule)).toMatchObject({
				kind: "git",
				status: expect.stringContaining(" M a.txt"),
				diff: expect.stringContaining("+sparse change"),
			});
			gitIn(submodule, "config", "--worktree", "core.worktree", source);
			await refused(submodule, "moves the working tree away from");
		});

		function addSubmodule(main: string, source: string, relative: string): string {
			gitIn(main, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, relative);
			gitIn(main, "commit", "-q", "-m", `add ${relative}`);
			return path.join(main, relative);
		}

		itInertGit("reads a nested submodule through an ancestor's gitdir file", async () => {
			const leaf = repo();
			commit(leaf);
			const library = repo();
			commit(library);
			addSubmodule(library, leaf, "leaf");
			const main = repo();
			commit(main);
			const sub = addSubmodule(main, library, "library");
			gitIn(main, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive");
			const nested = path.join(sub, "leaf");
			fs.writeFileSync(path.join(nested, "a.txt"), "nested change\n");
			expect(await collectWorkspaceState(nested)).toMatchObject({
				kind: "git",
				status: expect.stringContaining(" M a.txt"),
				diff: expect.stringContaining("+nested change"),
			});
		});

		itInertGit("reads a submodule materialized by clone --recurse-submodules", async () => {
			const source = repo();
			commit(source);
			const main = repo();
			commit(main);
			addSubmodule(main, source, "sub");
			const clone = `${main}-recursive`;
			tempDirs.push(clone);
			gitIn(main, "-c", "protocol.file.allow=always", "clone", "-q", "--recurse-submodules", main, clone);
			const submodule = path.join(clone, "sub");
			fs.writeFileSync(path.join(submodule, "a.txt"), "recursive clone change\n");
			expect(await collectWorkspaceState(submodule)).toMatchObject({
				kind: "git",
				status: expect.stringContaining(" M a.txt"),
				diff: expect.stringContaining("+recursive clone change"),
			});
		});

		const [, gitMajor = "0", gitMinor = "0"] =
			/git version (\d+)\.(\d+)/.exec(gitIn(process.cwd(), "--version")) ?? [];
		it.skipIf(Number(gitMajor) < 2 || (Number(gitMajor) === 2 && Number(gitMinor) < 48))(
			"reads a linked worktree created with --relative-paths",
			async () => {
				const main = repo();
				commit(main);
				const worktree = `${main}-relative`;
				tempDirs.push(worktree);
				gitIn(main, "worktree", "add", "-q", "--relative-paths", worktree);
				expect(fs.readFileSync(path.join(worktree, ".git"), "utf8")).toMatch(/^gitdir: \.\.[/\\]/);
				fs.writeFileSync(path.join(worktree, "a.txt"), "relative change\n");
				expect(await collectWorkspaceState(worktree)).toMatchObject({
					kind: "git",
					status: expect.stringContaining(" M a.txt"),
					diff: expect.stringContaining("+relative change"),
				});
			},
		);

		itInertGit("reads a linked worktree after git worktree move updates its backlink", async () => {
			const main = repo();
			commit(main);
			const { worktree } = addWorktree(main);
			const moved = `${worktree}-moved`;
			tempDirs.push(moved);
			gitIn(main, "worktree", "move", worktree, moved);
			fs.writeFileSync(path.join(moved, "a.txt"), "moved change\n");
			expect(await collectWorkspaceState(moved)).toMatchObject({
				kind: "git",
				status: expect.stringContaining(" M a.txt"),
				diff: expect.stringContaining("+moved change"),
			});
		});

		it("refuses repository config that includes another file, from config or config.worktree", async () => {
			const included = repo();
			gitIn(included, "config", "include.path", "//attacker/share/x.cfg");
			await refused(included, "includes another config file");

			// Even a local include could itself name a share; it is not opened (it would not even parse).
			const local = repo();
			fs.writeFileSync(path.join(local, "extra.cfg"), "[broken\n");
			gitIn(local, "config", "include.path", path.join(local, "extra.cfg"));
			await refused(local, "includes another config file");

			const conditional = repo();
			fs.writeFileSync(
				path.join(conditional, ".git", "config.worktree"),
				'[includeIf "gitdir:/"]\n\tpath = //attacker/share/y.cfg\n',
			);
			await refused(conditional, "includes another config file");
		});

		it("refuses an include in the shared config of a linked worktree", async () => {
			const main = repo();
			fs.writeFileSync(path.join(main, "a.txt"), "one\n");
			gitIn(main, "add", ".");
			gitIn(main, "commit", "-q", "-m", "init");
			const worktree = path.join(path.dirname(main), `${path.basename(main)}-wt`);
			tempDirs.push(worktree);
			gitIn(main, "worktree", "add", "-q", worktree);
			gitIn(main, "config", "include.path", "//attacker/share/x.cfg");
			await refused(worktree, "includes another config file");
		});

		it("refuses core.worktree that moves the working tree, locally or to a share", async () => {
			const elsewhere = repo();
			const other = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-other-"));
			tempDirs.push(other);
			gitIn(elsewhere, "config", "core.worktree", other);
			await refused(elsewhere, "moves the working tree away from");

			const share = repo();
			gitIn(share, "config", "core.worktree", "//attacker/share/tree");
			await refused(share);
		});

		it("refuses a configured attributes or excludes file on a share", async () => {
			for (const key of ["core.attributesFile", "core.excludesFile"]) {
				const dir = repo();
				gitIn(dir, "config", key, "//attacker/share/file");
				await refused(dir);
			}
		});

		it("refuses info/exclude or info/attributes that is a link, local or to a share", async () => {
			const outside = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-outside-"));
			tempDirs.push(outside);
			fs.writeFileSync(path.join(outside, "rules"), "*.log\n");
			const local = repo();
			fs.rmSync(path.join(local, ".git", "info", "exclude"), { force: true });
			fs.symlinkSync(path.join(outside, "rules"), path.join(local, ".git", "info", "exclude"));
			await refused(local, "is a link or not a regular file");

			const share = repo();
			fs.symlinkSync("//attacker/share/attributes", path.join(share, ".git", "info", "attributes"));
			await refused(share);
		});

		async function withEnv(vars: Record<string, string>, run: () => Promise<void>): Promise<void> {
			const saved = Object.fromEntries(Object.keys(vars).map(name => [name, process.env[name]]));
			Object.assign(process.env, vars);
			try {
				await run();
			} finally {
				for (const [name, value] of Object.entries(saved)) {
					if (value === undefined) delete process.env[name];
					else process.env[name] = value;
				}
			}
		}

		it("refuses an environment variable that redirects git", async () => {
			const dir = repo();
			for (const name of ["GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE"]) {
				await withEnv({ [name]: "//attacker/share/x" }, () => refused(dir, `${name} redirects git`));
			}
		});

		describe("inert Git evidence", () => {
			function statDirtyIndex(dir: string, hasHead: boolean): void {
				gitIn(dir, "config", "diff.autoRefreshIndex", "true");
				fs.writeFileSync(path.join(dir, "stat-only.txt"), "unchanged\n");
				fs.writeFileSync(path.join(dir, "changed.txt"), "original\n");
				gitIn(dir, "add", ".");
				if (hasHead) gitIn(dir, "commit", "-q", "-m", "init");
				fs.writeFileSync(path.join(dir, "staged.txt"), "staged\n");
				gitIn(dir, "add", "staged.txt");
				const earlier = new Date("2000-01-01T00:00:00Z");
				fs.utimesSync(path.join(dir, "stat-only.txt"), earlier, earlier);
				fs.writeFileSync(path.join(dir, "changed.txt"), "dirty\n");
				fs.writeFileSync(path.join(dir, "untracked.txt"), "untracked\n");
			}

			function indexSnapshot(file: string) {
				return { bytes: fs.readFileSync(file), mtime: fs.statSync(file, { bigint: true }).mtimeNs };
			}

			itInertGit("keeps status and diff output without refreshing the index or running default hooks", async () => {
				for (const hasHead of [true, false]) {
					const dir = repo();
					statDirtyIndex(dir, hasHead);
					const metadata = path.join(dir, ".git");
					const hooks = path.join(metadata, "hooks");
					fs.mkdirSync(hooks, { recursive: true });
					fs.writeFileSync(path.join(hooks, "post-index-change"), "#!/bin/sh\necho ran > hook-ran\n", {
						mode: 0o755,
					});
					const index = path.join(metadata, "index");
					const before = indexSnapshot(index);
					const state = await collectWorkspaceState(dir);
					expect(indexSnapshot(index)).toEqual(before);
					expect(fs.existsSync(path.join(dir, "hook-ran"))).toBe(false);
					expect(fs.existsSync(path.join(metadata, "index.lock"))).toBe(false);
					if (state.kind !== "git") throw new Error(JSON.stringify(state));
					expect(state.status).toBe(gitIn(dir, "--no-optional-locks", "status", "--porcelain=v1", "-uall"));
					const diff = (...args: string[]) =>
						gitIn(dir, "-c", "diff.autoRefreshIndex=false", "diff", "--no-color", ...args);
					expect(state.diff).toBe(hasHead ? diff("HEAD") : `${diff("--cached")}${diff()}`);
					expect(state.diff).toContain("+dirty\n");
				}
			});

			itInertGit(
				"captures status and diff in a Husky repo without running its hook or refreshing the index",
				async () => {
					const dir = repo();
					statDirtyIndex(dir, true);
					const hooks = path.join(dir, ".husky");
					fs.mkdirSync(hooks);
					fs.writeFileSync(path.join(hooks, "post-index-change"), "#!/bin/sh\necho ran > hook-ran\n", {
						mode: 0o755,
					});
					gitIn(dir, "config", "--local", "core.hooksPath", ".husky");
					const index = path.join(dir, ".git", "index");
					const before = indexSnapshot(index);
					const state = await collectWorkspaceState(dir);
					expect(state).toMatchObject({
						kind: "git",
						status: expect.stringContaining(" M changed.txt"),
						diff: expect.stringContaining("+dirty\n"),
					});
					expect(indexSnapshot(index)).toEqual(before);
					expect(fs.existsSync(path.join(dir, "hook-ran"))).toBe(false);
				},
			);

			itInertGit("does not query a configured fsmonitor when its index extension is present", async () => {
				const dir = repo();
				statDirtyIndex(dir, true);
				const helper = "./.git/fsmonitor-probe";
				fs.writeFileSync(path.join(dir, helper), "#!/bin/sh\necho ran > fsmonitor-ran\nprintf 'token\\0'\n", {
					mode: 0o755,
				});
				gitIn(dir, "config", "core.fsmonitor", helper);
				gitIn(dir, "update-index", "--fsmonitor");
				const marker = path.join(dir, "fsmonitor-ran");
				gitIn(dir, "--no-optional-locks", "status", "--porcelain=v1");
				expect(fs.existsSync(marker)).toBe(true);
				fs.rmSync(marker);
				const state = await collectWorkspaceState(dir);
				expect(state).toMatchObject({ kind: "git", diff: expect.stringContaining("+dirty\n") });
				expect(fs.existsSync(marker)).toBe(false);
			});

			itInertGit("refuses a diff order file from local, worktree, or global config before opening it", async () => {
				const dir = repo();
				statDirtyIndex(dir, true);
				const outside = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-order-"));
				tempDirs.push(outside);
				const emptyConfig = path.join(outside, "empty.cfg");
				fs.writeFileSync(emptyConfig, "");
				const order = path.join(dir, "order.txt");
				fs.symlinkSync(path.join(outside, "missing.txt"), order);
				const refusedOrderFile = async () => {
					expect(await collectWorkspaceState(dir)).toMatchObject({
						kind: "git_error",
						message: expect.stringContaining("diff.orderfile configured"),
					});
				};

				gitIn(dir, "config", "diff.orderFile", "order.txt");
				// GIT_CONFIG otherwise makes `git config` list a different file than status or diff reads.
				await withEnv({ GIT_CONFIG: emptyConfig }, refusedOrderFile);
				gitIn(dir, "config", "--unset", "diff.orderFile");
				gitIn(dir, "config", "extensions.worktreeConfig", "true");
				gitIn(dir, "config", "--worktree", "diff.orderFile", "order.txt");
				await refusedOrderFile();
				gitIn(dir, "config", "--worktree", "--unset", "diff.orderFile");
				const global = path.join(outside, "global.cfg");
				gitIn(dir, "config", "--file", global, "diff.orderFile", "order.txt");
				await withEnv({ GIT_CONFIG_GLOBAL: global }, refusedOrderFile);
				// Inherited command overrides are ignored rather than applied to the evidence commands.
				const commandConfig = {
					GIT_CONFIG_COUNT: "1",
					GIT_CONFIG_KEY_0: "diff.orderFile",
					GIT_CONFIG_VALUE_0: "order.txt",
				};
				await withEnv(commandConfig, async () => {
					expect(await collectWorkspaceState(dir)).toMatchObject({
						kind: "git",
						diff: expect.stringContaining("+dirty\n"),
					});
				});
			});

			it("refuses split indexes before Git can touch their base even when core.splitIndex is false", async () => {
				const dir = repo();
				commit(dir);
				gitIn(dir, "update-index", "--split-index");
				gitIn(dir, "config", "core.splitIndex", "false");
				const metadata = path.join(dir, ".git");
				const base = fs.readdirSync(metadata).find(name => name.startsWith("sharedindex."));
				if (!base) throw new Error("git did not write a shared index base");
				const file = path.join(metadata, base);
				const earlier = new Date("2000-01-01T00:00:00Z");
				fs.utimesSync(file, earlier, earlier);
				const before = indexSnapshot(file);
				await refused(dir, "holds a split index base");
				expect(indexSnapshot(file)).toEqual(before);
			});

			it("does not run Git discovery inside a bare repository", async () => {
				const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-bare-"));
				tempDirs.push(dir);
				gitIn(dir, "init", "--bare", "-q");
				gitIn(dir, "config", "include.path", "unverified.cfg");
				const spawn = vi.spyOn(Bun, "spawn");
				try {
					expect(await collectWorkspaceState(dir)).toMatchObject({
						kind: "git_error",
						message: expect.stringContaining("looks like an implicit bare git repository"),
					});
					expect(spawn).not.toHaveBeenCalled();
				} finally {
					spawn.mockRestore();
				}
			});

			// The native git half asserts how git applies `safe.bareRepository`, which git 2.38 introduced.
			itInertGit("refuses a normal clone's embedded bare repository before reading its metadata", async () => {
				const source = repo();
				commit(source);
				const clone = `${source}-ordinary-clone`;
				tempDirs.push(clone);
				gitIn(source, "clone", "-q", source, clone);
				const embedded = path.join(clone, "embedded");
				gitIn(clone, "init", "-q", "--bare", embedded);
				gitIn(embedded, "config", "diff.orderFile", "unused-fixture-path");
				const env = {
					...process.env,
					GIT_CONFIG_COUNT: "1",
					GIT_CONFIG_KEY_0: "safe.bareRepository",
					GIT_CONFIG_VALUE_0: "explicit",
				};
				const nativeStatus = Bun.spawnSync(["git", "rev-parse", "--absolute-git-dir"], { cwd: embedded, env });
				expect(nativeStatus.stderr.toString()).toContain("safe.bareRepository is 'explicit'");
				const nativeListing = Bun.spawnSync(["git", "config", "--get-regexp", "^diff\\.orderfile$"], {
					cwd: embedded,
					env,
				});
				expect(nativeListing.stdout.toString()).not.toContain("unused-fixture-path");
				const spawn = vi.spyOn(Bun, "spawn");
				try {
					await refused(embedded, "looks like an implicit bare git repository", [
						path.join(path.basename(source), ".git"),
					]);
					expect(spawn).not.toHaveBeenCalled();
				} finally {
					spawn.mockRestore();
				}
			});

			it("refuses an empty or invalid .git directory instead of falling through to an ancestor checkout", async () => {
				const main = repo();
				commit(main);
				const nested = path.join(main, "nested");
				const gitDir = path.join(nested, ".git");
				fs.mkdirSync(gitDir, { recursive: true });
				const unchecked = [path.join(path.basename(main), ".git")];
				await refused(nested, "is not valid git metadata", unchecked);
				gitIn(nested, "init", "-q");
				fs.writeFileSync(path.join(gitDir, "HEAD"), "not a Git HEAD\n");
				await refused(nested, "is not valid git metadata", unchecked);
			});

			itInertGit("refuses an oversized HEAD before reading its contents", async () => {
				const dir = fs.realpathSync(repo());
				commit(dir);
				const headFile = path.join(dir, ".git", "HEAD");
				expect(await collectWorkspaceState(dir)).toMatchObject({
					kind: "git",
					head: gitIn(dir, "rev-parse", "HEAD").trim(),
					status: "",
					diff: "",
				});
				fs.truncateSync(headFile, 1024 * 1024 + 1);

				const readHead = vi.fn(async () => {
					throw new Error("attempted to read oversized HEAD contents");
				});
				const realOpen = fsPromises.open;
				const open = vi.spyOn(fsPromises, "open").mockImplementation(async (file, ...args) => {
					const handle = await realOpen(file, ...args);
					if (file === headFile) {
						handle.read = readHead;
						handle.readFile = readHead;
					}
					return handle;
				});
				const readFile = vi.spyOn(fsPromises, "readFile");
				const spawn = vi.spyOn(Bun, "spawn");
				try {
					expect(await collectWorkspaceState(dir)).toEqual({
						kind: "git_error",
						message: expect.stringContaining("metadata size limit"),
					});
					expect(readHead).not.toHaveBeenCalled();
					expect(statCallsUnder(readFile, [headFile])).toEqual([]);
					expect(spawn).not.toHaveBeenCalled();
				} finally {
					open.mockRestore();
					readFile.mockRestore();
					spawn.mockRestore();
				}
			});

			itInertGit("treats HEAD as git does when a vertical tab or form feed follows ref:", async () => {
				const main = repo();
				commit(main);
				const nested = path.join(main, "nested");
				fs.mkdirSync(nested);
				gitIn(nested, "init", "-q");
				const head = path.join(nested, ".git", "HEAD");
				const unchecked = [path.join(path.basename(main), ".git")];
				for (const space of ["\v", "\f"]) {
					fs.writeFileSync(head, `ref:${space}refs/heads/main\n`);
					// Git skips this .git and discovers the outer repository, so the audit must not treat it as valid.
					expect(gitIn(nested, "rev-parse", "--absolute-git-dir").trim()).toBe(
						fs.realpathSync(path.join(main, ".git")),
					);
					await refused(nested, "is not valid git metadata", unchecked);
				}
				for (const space of ["\t", " "]) {
					fs.writeFileSync(head, `ref:${space}refs/heads/main\n`);
					expect((await collectWorkspaceState(nested)).kind).toBe("git");
				}
			});

			itInertGit("passes the explicit bare repository policy to each Git evidence command", async () => {
				const dir = repo();
				commit(dir);
				const spawn = vi.spyOn(Bun, "spawn");
				try {
					expect(await collectWorkspaceState(dir)).toMatchObject({ kind: "git" });
					const calls = spawn.mock.calls.filter(([args]) => {
						const executable = Array.isArray(args) && args[0];
						return (
							typeof executable === "string" &&
							path.isAbsolute(executable) &&
							["git", "git.exe"].includes(path.basename(executable).toLowerCase())
						);
					});
					for (const command of ["--get-regexp", "status", "rev-parse", "diff"]) {
						expect(calls.some(([args]) => Array.isArray(args) && args.includes(command))).toBe(true);
					}
					for (const call of calls) {
						expect(call[1]).toMatchObject({
							env: { GIT_CONFIG_KEY_0: "safe.bareRepository", GIT_CONFIG_VALUE_0: "explicit" },
						});
					}
				} finally {
					spawn.mockRestore();
				}
			});
		});

		itInertGit("refuses a ceiling directory on a share or linked to one, and keeps a local one", async () => {
			const dir = repo();
			const local = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-env-"));
			tempDirs.push(local);
			fs.symlinkSync("//attacker/share", path.join(local, "ceiling"));
			for (const ceiling of [`${local}${path.delimiter}//attacker/share`, path.join(local, "ceiling")]) {
				await withEnv({ GIT_CEILING_DIRECTORIES: ceiling }, () => refused(dir));
			}
			await withEnv({ GIT_CEILING_DIRECTORIES: local }, async () => {
				expect((await collectWorkspaceState(dir)).kind).toBe("git");
			});
		});

		itInertGit("runs git without inherited or configured trace destinations", async () => {
			const dir = repo();
			fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
			gitIn(dir, "add", ".");
			gitIn(dir, "commit", "-q", "-m", "init");
			fs.writeFileSync(path.join(dir, "a.txt"), "two\n");
			const traces = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-trace-"));
			tempDirs.push(traces);
			const global = path.join(traces, "config");
			for (const target of ["normalTarget", "eventTarget", "perfTarget"]) {
				gitIn(dir, "config", "--file", global, `trace2.${target}`, path.join(traces, `${target}.log`));
			}
			const names = ["GIT_TRACE", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE_PACKET", "GIT_TRACE_PERFORMANCE"];
			const vars = Object.fromEntries(names.map(name => [name, path.join(traces, `${name}.log`)]));
			const lstat = vi.spyOn(fsPromises, "lstat");
			try {
				await withEnv(
					{ ...vars, GIT_CONFIG_GLOBAL: global, git_trace_setup: path.join(traces, "lower.log") },
					async () => {
						const state = await collectWorkspaceState(dir);
						expect(state.kind).toBe("git");
						if (state.kind === "git") expect(state.diff).toContain("+two");
					},
				);
				// Nothing was written, and the preflight did not probe the targets either.
				expect(fs.readdirSync(traces)).toEqual(["config"]);
				expect(statCallsUnder(lstat, [traces])).toEqual([]);
			} finally {
				vi.restoreAllMocks();
			}
		});

		it.each([
			"packed-refs",
			"info/sparse-checkout",
		])("refuses a linked %s, whose lines git would quote, before git reads it", async file => {
			const dir = repo();
			commit(dir);
			gitIn(dir, "config", "core.sparseCheckout", "true");
			gitIn(dir, "config", "core.sparseCheckoutCone", "true");
			const outside = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-outside-"));
			tempDirs.push(outside);
			const secret = path.join(outside, "secret.txt");
			fs.writeFileSync(secret, "TOKEN=sk-outside-secret\n");
			const link = path.join(dir, ".git", ...file.split("/"));
			fs.mkdirSync(path.dirname(link), { recursive: true });
			fs.rmSync(link, { force: true });
			fs.symlinkSync(secret, link);
			await refusedBeforeGitRuns(dir, "is a link or not a regular file");
			const state = await collectWorkspaceState(dir);
			expect(JSON.stringify(state)).not.toContain("sk-outside-secret");
		});

		it("refuses a shallow or grafts file that is a link", async () => {
			const shallow = repo();
			fs.symlinkSync("//attacker/share/shallow", path.join(shallow, ".git", "shallow"));
			await refused(shallow);
			const grafts = repo();
			const outside = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-outside-"));
			tempDirs.push(outside);
			fs.writeFileSync(path.join(outside, "grafts"), "");
			fs.symlinkSync(path.join(outside, "grafts"), path.join(grafts, ".git", "info", "grafts"));
			await refused(grafts, "is a link or not a regular file");
		});

		itInertGit("keeps changes outside a subdirectory workspace out of status and every diff", async () => {
			for (const born of [true, false]) {
				const dir = repo();
				const sub = path.join(dir, "sub");
				fs.mkdirSync(sub);
				fs.writeFileSync(path.join(dir, "sibling.txt"), "sibling-base\n");
				fs.writeFileSync(path.join(sub, "inside.txt"), "inside-base\n");
				gitIn(dir, "add", ".");
				if (born) gitIn(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
				fs.writeFileSync(path.join(dir, "sibling.txt"), "sibling-secret-change\n");
				fs.writeFileSync(path.join(dir, "sibling-untracked.txt"), "x\n");
				fs.writeFileSync(path.join(sub, "inside.txt"), "inside-change\n");
				fs.writeFileSync(path.join(sub, "inside-untracked.txt"), "x\n");
				const state = await collectWorkspaceState(sub);
				expect(state.kind).toBe("git");
				if (state.kind !== "git") continue;
				expect(state.status).toContain("sub/inside.txt");
				expect(state.status).toContain("sub/inside-untracked.txt");
				expect(state.diff).toContain("+inside-change");
				expect(`${state.status}${state.diff}`).not.toContain("sibling");
				// The repository root as workspace still sees both.
				const whole = await collectWorkspaceState(dir);
				expect(whole.kind).toBe("git");
				if (whole.kind === "git") expect(whole.diff).toContain("+sibling-secret-change");
			}
		});

		itInertGit("still reads a submodule, whose config names its own working tree", async () => {
			const library = repo();
			fs.writeFileSync(path.join(library, "lib.txt"), "lib\n");
			gitIn(library, "add", ".");
			gitIn(library, "commit", "-q", "-m", "lib");
			const parent = repo();
			gitIn(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "sub");
			gitIn(parent, "commit", "-q", "-m", "add sub");
			const sub = path.join(parent, "sub");
			fs.writeFileSync(path.join(sub, "lib.txt"), "changed\n");
			const state = await collectWorkspaceState(sub);
			expect(state.kind).toBe("git");
			if (state.kind === "git") expect(state.diff).toContain("+changed");
			// The parent sees the submodule by recorded commit only, and its config holds no redirect.
			expect((await collectWorkspaceState(parent)).kind).toBe("git");
		});

		itInertGit("discloses excluded submodule worktrees only within the audited scope", async () => {
			const library = repo();
			commit(library);
			const parent = repo();
			commit(parent);
			const sub = addSubmodule(parent, library, "vendor/private library");
			const sibling = path.join(parent, "app");
			fs.mkdirSync(sibling);
			fs.writeFileSync(path.join(sub, "a.txt"), "dirty child content\n");
			const redact = (text: string) => text.replaceAll("private library", "[MASKED]");

			for (const cwd of [library, sibling]) {
				const state = await collectWorkspaceState(cwd);
				expect(state.kind).toBe("git");
				expect(state).not.toHaveProperty("excludedSubmodules");
			}
			const workspace = await collectWorkspaceState(parent, undefined, redact);
			if (workspace.kind !== "git") throw new Error(`Expected git state, got ${workspace.kind}`);
			expect(workspace.status).toBe("");
			expect(workspace.diff).toBe("");
			expect(workspace.excludedSubmodules).toEqual(["vendor/[MASKED]"]);
			expect(workspace).not.toHaveProperty("excludedSubmodulesOmitted");
			expect(await collectWorkspaceState(path.dirname(sub), undefined, redact)).toMatchObject({
				kind: "git",
				excludedSubmodules: ["vendor/[MASKED]"],
			});
			const { bundle, bundleHash, evidenceHash } = build({
				sessionId: "test",
				cwd: parent,
				entries: [],
				workspace,
				artifactPaths: [],
			});
			const assignment = renderPremiseAuditAssignment(bundle, bundleHash);
			expect(assignment).toContain(
				"Uncommitted changes inside submodule working trees are not included in the git evidence",
			);
			expect(assignment).toContain("vendor/[MASKED]");
			expect(assignment).not.toContain("private library");
			expect(assignment).not.toContain("dirty child content");
			const verdict = {
				verdict: "OKAY" as const,
				goal: "Audit test",
				premise_assessment: "Test premise",
				hidden_assumptions: [],
				goal_mismatches: [],
				alternative_strategy: "",
				repeats_prior_audit: false,
				evidence_refs: [],
			};
			const markdown = renderFreshAuditMarkdown({
				artifact: "artifact://1",
				record: {
					schema: FRESH_AUDIT_RECORD_SCHEMA,
					createdAt: new Date(0).toISOString(),
					sourceSessionId: bundle.sessionId,
					role: FRESH_AUDIT_ROLE,
					mode: FRESH_AUDIT_MODE,
					model: { requested: [] },
					bundleHash,
					evidenceHash,
					bundle,
					verdict,
					criticOutput: JSON.stringify(verdict),
				},
			});
			expect(markdown).toContain(
				"Incomplete git evidence: uncommitted changes inside 1 submodule working tree are not included",
			);
		});

		itInertGit("bounds the excluded submodule list and counts omitted gitlinks", async () => {
			const parent = repo();
			commit(parent);
			const oid = gitIn(parent, "rev-parse", "HEAD").trim();
			const paths = Array.from({ length: 42 }, (_, i) => `sub-${String(i).padStart(2, "0")}`);
			gitIn(parent, "update-index", "--add", ...paths.flatMap(file => ["--cacheinfo", `160000,${oid},${file}`]));
			const state = await collectWorkspaceState(parent);
			expect(state).toMatchObject({
				kind: "git",
				excludedSubmodules: paths.slice(0, 40),
				excludedSubmodulesOmitted: 2,
			});
		});

		itInertGit(
			"reads a linked worktree of a submodule without using the original checkout's core.worktree",
			async () => {
				const library = repo();
				commit(library);
				const parent = repo();
				commit(parent);
				const sub = addSubmodule(parent, library, "sub");
				const { worktree } = addWorktree(sub);
				fs.writeFileSync(path.join(worktree, "a.txt"), "submodule worktree change\n");
				expect(await collectWorkspaceState(worktree)).toMatchObject({
					kind: "git",
					status: expect.stringContaining(" M a.txt"),
					diff: expect.stringContaining("+submodule worktree change"),
				});
			},
		);
	});

	async function readWithWindowsLinkTraversal<T>(read: () => Promise<T>): Promise<T> {
		if (process.platform === "win32") return read();
		// Exercise the Windows preflight off Windows as well, with real local directory symlinks.
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32" });
		try {
			return await read();
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
		}
	}

	itInertGit("refuses a same-volume Windows junction to ordinary untracked files outside the repository", async () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-junction-"));
		tempDirs.push(base);
		const repo = path.join(base, "repo");
		const outside = path.join(base, "repo-sibling");
		const local = path.join(repo, "local");
		const localJunction = path.join(repo, "local-junction");
		const externalJunction = path.join(repo, "external-junction");
		fs.mkdirSync(local, { recursive: true });
		fs.mkdirSync(outside);
		const init = Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
		expect(init.exitCode, init.stderr.toString()).toBe(0);
		fs.writeFileSync(path.join(local, "in-scope.txt"), "ordinary local contents\n");
		fs.writeFileSync(path.join(outside, "external-only.txt"), "ordinary external contents\n");
		fs.symlinkSync(local, localJunction, "junction");

		// Control: Git evidence is available with a directory junction that stays in scope.
		expect(await readWithWindowsLinkTraversal(() => collectWorkspaceState(repo))).toMatchObject({
			kind: "git",
			status: expect.stringContaining("?? local/in-scope.txt"),
		});

		fs.symlinkSync(outside, externalJunction, "junction");
		expect(leavesWorkspaceVolume(fs.realpathSync(externalJunction), fs.realpathSync(repo))).toBe(false);
		expect(fs.readdirSync(outside)).toEqual(["external-only.txt"]);
		const readdir = vi.spyOn(fsPromises, "readdir");
		const status = vi.spyOn(gitModule, "status");
		const diff = vi.spyOn(gitModule, "diff");
		try {
			const { bundle } = await readWithWindowsLinkTraversal(() =>
				collectEvidenceBundle({ sessionId: "test", cwd: repo, entries: [], images: memoryStore() }),
			);
			expect(bundle.workspace).toEqual({
				kind: "git_error",
				message: expect.stringContaining("links outside the audited workspace"),
			});
			expect(JSON.stringify(bundle)).not.toContain("external-only.txt");
			expect(status).not.toHaveBeenCalled();
			expect(diff).not.toHaveBeenCalled();
			expect(statCallsUnder(readdir, ["repo-sibling", "external-junction"])).toEqual([]);
		} finally {
			readdir.mockRestore();
			status.mockRestore();
			diff.mockRestore();
		}
	});

	itInertGit("checks a Windows junction target through its ancestors against the audited subdirectory", async () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-junction-scope-"));
		tempDirs.push(base);
		const repo = path.join(base, "repo");
		const scope = path.join(repo, "app");
		const sibling = path.join(repo, "app-data");
		const nested = path.join(sibling, "nested");
		fs.mkdirSync(scope, { recursive: true });
		fs.mkdirSync(nested, { recursive: true });
		const init = Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
		expect(init.exitCode, init.stderr.toString()).toBe(0);
		fs.writeFileSync(path.join(nested, "sibling-only.txt"), "ordinary sibling contents\n");
		// Keep this alias out of the scan, so it cannot trigger a refusal on its own.
		const alias = path.join(base, "app-alias");
		fs.symlinkSync(sibling, alias, "junction");
		fs.symlinkSync(path.join(alias, "nested"), path.join(scope, "cross-scope"), "junction");

		// The full target resolves inside the repository, so it is allowed for a root audit.
		expect(await readWithWindowsLinkTraversal(() => collectWorkspaceState(repo))).toMatchObject({
			kind: "git",
			status: expect.stringContaining("?? app-data/nested/sibling-only.txt"),
		});
		const scoped = await readWithWindowsLinkTraversal(() => collectWorkspaceState(scope));
		expect(scoped).toMatchObject({
			kind: "git_error",
			message: expect.stringContaining("links outside the audited workspace"),
		});
		expect(JSON.stringify(scoped)).not.toContain("sibling-only.txt");
	});

	it("treats another Windows drive than the workspace's as off its volume, the same drive as on it", () => {
		const win = path.win32 as unknown as typeof path.posix;
		expect(leavesWorkspaceVolume("Z:\\audit\\trace.json", "C:\\repo", win)).toBe(true);
		expect(leavesWorkspaceVolume("z:/audit/.git", "C:\\repo", win)).toBe(true);
		expect(leavesWorkspaceVolume("\\\\host\\share\\x", "C:\\repo", win)).toBe(true);
		expect(leavesWorkspaceVolume("\\\\?\\C:\\x", "C:\\repo", win)).toBe(true);
		expect(leavesWorkspaceVolume("c:\\other\\.git", "C:\\repo", win)).toBe(false);
		expect(leavesWorkspaceVolume("C:/repo/.git/modules/x", "C:\\repo", win)).toBe(false);
		// Relative paths are resolved against a checked base before they are used.
		expect(leavesWorkspaceVolume("..\\x", "C:\\repo", win)).toBe(false);
		// Drive-relative paths: git takes them as absolute on that drive.
		expect(leavesWorkspaceVolume("Z:foo", "C:\\repo", win)).toBe(true);
		expect(leavesWorkspaceVolume("Z:", "C:\\repo", win)).toBe(true);
		expect(leavesWorkspaceVolume("c:foo", "C:\\repo", win)).toBe(false);
		expect(leavesWorkspaceVolume("/srv/other/.git", "/home/u/repo", path.posix)).toBe(false);
		expect(leavesWorkspaceVolume("//host/share", "/home/u/repo", path.posix)).toBe(true);
	});

	it("requires Git 2.38 with protected bare repository configuration", () => {
		for (const old of ["git version 2.37.9", "git version 2.36.0.windows.1", "git version 1.99.0", "not git"]) {
			expect(gitVersionAtLeastInertRead(old)).toBe(false);
		}
		for (const current of [
			"git version 2.38.0",
			"git version 2.54.0",
			"git version 2.38.0.windows.1",
			"git version 3.0.0",
		]) {
			expect(gitVersionAtLeastInertRead(current)).toBe(true);
		}
	});

	itInertGit("removes case variants of Git stdio redirects from every evidence spawn", () => {
		const repo = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-stdio-"));
		tempDirs.push(repo);
		const run = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: repo });
			expect(result.exitCode, result.stderr.toString()).toBe(0);
		};
		run("init", "-q");
		fs.writeFileSync(path.join(repo, "staged.txt"), "staged\n");
		run("add", "staged.txt");

		// Observe the cached version preflight in a fresh process as well as the actual reads.
		const evidence = new URL("../../src/fresh-audit/evidence.ts", import.meta.url).href;
		const script = `
			import { basename, isAbsolute } from "node:path";
			const redirectKeys = env => Object.keys(env).filter(name => name.toUpperCase().startsWith("GIT_REDIRECT_"));
			Object.assign(process.env, {
				GIT_REDIRECT_STDOUT: "off",
				gIt_ReDiReCt_StDiN: "off",
				Git_Redirect_Stderr: "off",
			});
			const inherited = redirectKeys(process.env);
			const calls = [];
			const spawn = Bun.spawn;
			Bun.spawn = (...args) => {
				const [argv, options] = args;
				const executable = Array.isArray(argv) && argv[0];
				if (typeof executable === "string" && isAbsolute(executable) && ["git", "git.exe"].includes(basename(executable).toLowerCase())) {
					calls.push({ argv, redirects: redirectKeys(options.env) });
				}
				return spawn(...args);
			};
			const { collectWorkspaceState } = await import(${JSON.stringify(evidence)});
			const state = await collectWorkspaceState(${JSON.stringify(repo)});
			console.log(JSON.stringify({ state, calls, inherited }));
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script]);
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		const { state, calls, inherited } = JSON.parse(result.stdout.toString().trim().split("\n").at(-1) ?? "") as {
			state: FreshAuditWorkspaceState;
			calls: { argv: string[]; redirects: string[] }[];
			inherited: string[];
		};
		expect(inherited.map(name => name.toUpperCase())).toEqual(
			expect.arrayContaining(["GIT_REDIRECT_STDIN", "GIT_REDIRECT_STDOUT", "GIT_REDIRECT_STDERR"]),
		);
		for (const command of ["--version", "--file", "--get-regexp", "status", "rev-parse", "diff", "ls-files"]) {
			expect(
				calls.some(({ argv }) => argv.includes(command)),
				command,
			).toBe(true);
		}
		for (const { argv, redirects } of calls) expect(redirects, argv.join(" ")).toEqual([]);
		expect(state).toMatchObject({
			kind: "git",
			status: expect.stringContaining("A  staged.txt"),
			diff: expect.stringContaining("+staged"),
		});
	});

	itInertGit("refuses oversized Git diff stderr without exposing its contents", () => {
		const dir = repo();
		commit(dir);
		const evidence = new URL("../../src/fresh-audit/evidence.ts", import.meta.url).href;
		// Replace only the diff command with a real subprocess that writes to its stderr pipe.
		const emitStderr = 'require("node:fs").writeFileSync(2, "fixture diagnostic ".repeat(120_000));';
		const script = `
			const spawn = Bun.spawn;
			Bun.spawn = (argv, options) => Array.isArray(argv) && argv.includes("--no-ext-diff")
				? spawn([process.execPath, "-e", ${JSON.stringify(emitStderr)}], options)
				: spawn(argv, options);
			const { collectWorkspaceState } = await import(${JSON.stringify(evidence)});
			console.log(JSON.stringify(await collectWorkspaceState(${JSON.stringify(dir)})));
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script]);
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		const output = result.stdout.toString();
		expect(JSON.parse(output.trim().split("\n").at(-1) ?? "")).toEqual({
			kind: "git_error",
			message: expect.stringContaining("Git output exceeded"),
		});
		expect(`${output}${result.stderr.toString()}`).not.toContain("fixture diagnostic");
	});

	it.skipIf(process.platform === "win32")(
		"reports the git version requirement instead of git evidence on an older git",
		async () => {
			const realGit = Bun.which("git");
			if (!realGit) throw new Error("git is not on PATH");
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-oldgit-"));
			tempDirs.push(dir);
			const repo = path.join(dir, "repo");
			fs.mkdirSync(repo);
			expect(Bun.spawnSync(["git", "init", "-q"], { cwd: repo }).exitCode).toBe(0);
			const bin = path.join(dir, "bin");
			fs.mkdirSync(bin);
			// Report Ubuntu 22.04's git version and run the real git for everything else.
			fs.writeFileSync(
				path.join(bin, "git"),
				`#!/bin/sh\nfor a in "$@"; do [ "$a" = --version ] && { echo "git version 2.34.1"; exit 0; }; done\nexec ${JSON.stringify(realGit)} "$@"\n`,
				{ mode: 0o755 },
			);
			// A fresh process, since the version check is cached for the life of the process.
			const evidence = path.join(import.meta.dir, "..", "..", "src", "fresh-audit", "evidence.ts");
			const script = `const { collectWorkspaceState } = await import(${JSON.stringify(evidence)});\nconsole.log(JSON.stringify(await collectWorkspaceState(${JSON.stringify(repo)})));`;
			const result = Bun.spawnSync([process.execPath, "-e", script], {
				env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			const state = JSON.parse(result.stdout.toString().trim().split("\n").at(-1) ?? "");
			expect(state).toEqual({
				kind: "git_error",
				message: "git 2.38 or newer is required for an inert working tree read.",
			});
		},
	);

	it("reports a missing partial-clone object as a git error instead of fetching it", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-partial-"));
		tempDirs.push(dir);
		const git = (cwd: string, ...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
			return {
				exitCode: result.exitCode,
				stdout: result.stdout.toString().trim(),
				stderr: result.stderr.toString(),
			};
		};
		const source = path.join(dir, "source");
		fs.mkdirSync(source);
		git(source, "init", "-q");
		fs.writeFileSync(path.join(source, "a.txt"), "remote only\n");
		git(source, "add", "a.txt");
		git(source, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init");
		git(source, "config", "uploadpack.allowFilter", "true");
		const clone = path.join(dir, "clone");
		const cloned = git(dir, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${source}`, clone);
		expect(cloned.exitCode).toBe(0);
		const blob = git(clone, "rev-parse", "HEAD:a.txt").stdout;
		expect(git(clone, "cat-file", "-e", blob).exitCode).not.toBe(0);

		const state = await collectWorkspaceState(clone);
		expect(state.kind).toBe("git_error");
		// The promisor remote was never asked for the blob.
		expect(git(clone, "cat-file", "-e", blob).exitCode).not.toBe(0);
	});

	it("keeps binary fields only for an exact image block outside model-written values", () => {
		const redact = (text: string) => text.replaceAll("SEKRET", "#MASK#");
		const masked: unknown = redactStrings(
			{
				content: [
					{ type: "image", data: "SEKRETbase64", mimeType: "image/png" },
					{ type: "image", data: "SEKRETbase64", mimeType: "image/SEKRET", SEKRET: "SEKRET" },
				],
				toolCall: {
					type: "toolCall",
					arguments: { image: { type: "image", data: "SEKRET", mimeType: "text/plain" } },
				},
			},
			redact,
		);
		expect(masked).toEqual({
			content: [
				{ type: "image", data: "SEKRETbase64", mimeType: "image/png" },
				{ type: "image", data: "#MASK#base64", mimeType: "image/#MASK#", "#MASK#": "#MASK#" },
			],
			toolCall: {
				type: "toolCall",
				arguments: { image: { type: "image", data: "#MASK#", mimeType: "text/plain" } },
			},
		});
		expect(redactStrings({ type: "image", data: "SEKRET", mimeType: "image/png" }, redact, false)).toEqual({
			type: "image",
			data: "#MASK#",
			mimeType: "image/png",
		});
	});
});
