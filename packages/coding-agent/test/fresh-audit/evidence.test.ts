import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import {
	annotateArtifactPathExistence,
	type BuildEvidenceBundleInput,
	buildEvidenceBundle,
	collectEvidenceBundle,
	extractArtifactPaths,
	extractTrace,
	extractUserRequests,
	FRESH_AUDIT_ENTRY_TYPE,
	type FreshAuditEntryData,
	type FreshAuditImageRef,
	type FreshAuditImageStore,
	hashEvidenceBundle,
	redactStrings,
	resolveUserPath,
	resolveUserRequestImages,
} from "../../src/fresh-audit/evidence";
import { createSecretObfuscator } from "../../src/secrets";
import { SKILL_PROMPT_MESSAGE_TYPE } from "../../src/session/messages";
import type { CustomMessageEntry, SessionEntry } from "../../src/session/session-manager";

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
					arguments: { _i: "ANCHORED_INTENT reading chart", path: "charts/summary.png" },
				},
				{
					type: "toolCall",
					id: "call-2",
					name: "bash",
					arguments: { _i: "ANCHORED_INTENT one more gate", command: "bun test export" },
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
				{ index: 1, text: `/skill:demo ${args}`, pendingImages: [first, second] },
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
			artifactPaths: [],
		});
		const serialized = JSON.stringify(bundle);
		expect(serialized).not.toContain("SECRET_REASONING");
		expect(serialized).not.toContain("REDACTED_BLOB");
		expect(serialized).not.toContain("NARRATIVE_PROSE");
		expect(serialized).not.toContain("HANDOFF_PROSE");
		expect(serialized).not.toContain("auto continue");
		expect(serialized).not.toContain("ANCHORED_INTENT");
		expect(serialized).not.toContain('"_i"');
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
			{ kind: "user_bash", command: "ls out", exitCode: 0, output: "report.pdf" },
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
			{ kind: "user_bash", command: "ls out", exitCode: 0, output: "report.pdf" },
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
		const base = { sessionId: "s1", cwd: "/work", entries, artifactPaths: [] };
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
	});

	it("keeps the evidence hash stable across sessions and focus while the bundle hash changes", () => {
		const input = { cwd: "/work", entries: sampleEntries(), artifactPaths: [] };
		const a = build({ ...input, sessionId: "s1" });
		const b = build({ ...input, sessionId: "s2", userFocus: "check the premise" });
		expect(b.evidenceHash).toBe(a.evidenceHash);
		expect(b.bundleHash).not.toBe(a.bundleHash);
	});

	it("bounds the user focus and records how much was cut", () => {
		const input = { cwd: "/work", entries: sampleEntries(), artifactPaths: [] };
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
			artifactPaths: [],
		});
		expect(hashEvidenceBundle(JSON.parse(JSON.stringify(bundle)))).toBe(bundleHash);
	});

	it("records prior audit delta metadata for audit-on-audit loop detection", () => {
		const entries = sampleEntries();
		const base = { sessionId: "s1", cwd: "/work", artifactPaths: [] };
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
			artifactPaths: [],
		});
		expect(bundle.priorAudit).toBeUndefined();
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
