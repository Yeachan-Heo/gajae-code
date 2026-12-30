import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FRESH_AUDIT_RESTART_MESSAGE_TYPE } from "../src/fresh-audit/evidence";
import { newRestartSeedId, recordRestartSeedProvenance } from "../src/fresh-audit/seed-provenance";
import { readEmbeddedTranscriptHistory } from "../src/sdk/embedding";
import {
	parseStoredSessionEntriesStrict,
	STRICT_SESSION_MAX_DEPTH,
	STRICT_SESSION_MAX_EMPTY_LINES,
	STRICT_SESSION_MAX_RECORD_SLOTS,
	STRICT_SESSION_MAX_RECORDS,
} from "../src/sdk/session-readonly/format";
import { SecretObfuscator } from "../src/secrets/obfuscator";
import { RESUME_TRANSCRIPT_MAX_BYTES, SessionManager } from "../src/session/session-manager";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 });
const texts = (messages: readonly object[]) =>
	messages.map(message => {
		const content = "content" in message ? message.content : undefined;
		return Array.isArray(content) ? (content[0] as { text: string }).text : "";
	});

async function transcript() {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedding-history-")));
	const cwd = path.join(directory, "project");
	const agentDir = path.join(directory, "agent");
	await fs.mkdir(cwd);
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	const first = manager.appendMessage(user("first"));
	const second = manager.appendMessage(user("second"));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile()!;
	const sessionId = manager.getSessionId();
	await manager.close();
	return { directory, file, sessionId, first, second };
}

test("reads the conversation a transcript opens at without writing it", async () => {
	const { file, sessionId, second } = await transcript();
	const before = await fs.stat(file, { bigint: true });
	const history = await readEmbeddedTranscriptHistory(file);
	expect(history).toMatchObject({ sessionId, tail: second, leafId: second });
	expect(texts(history!.messages)).toEqual(["first", "second"]);
	const after = await fs.stat(file, { bigint: true });
	expect([after.ino, after.size, after.mtimeNs, after.ctimeNs]).toEqual([
		before.ino,
		before.size,
		before.mtimeNs,
		before.ctimeNs,
	]);
});

test("projects a seed-only restart under the trusted profile and current mask, never from transcript claims", async () => {
	const { directory } = await transcript();
	const agentDir = path.join(directory, "agent");
	const file = path.join(directory, "restart.jsonl");
	const header = { type: "session", version: 5, id: "successor", timestamp: "0", cwd: agentDir };
	const content = "OriginalRequestCanary8Q1";
	const details = {
		seedId: newRestartSeedId(),
		sourceSessionId: "source",
		sourceArtifact: "artifact://7",
		userRequests: [{ text: content, fieldSpans: [] }],
	};
	const seed = {
		type: "custom_message",
		customType: FRESH_AUDIT_RESTART_MESSAGE_TYPE,
		id: "seed",
		parentId: null,
		timestamp: new Date().toISOString(),
		attribution: "user",
		display: true,
		content,
		details,
	};
	await Bun.write(file, `${JSON.stringify(header)}\n${JSON.stringify(seed)}\n`);
	const preview = async (profile: string, mask?: SecretObfuscator) =>
		(await readEmbeddedTranscriptHistory(file, undefined, { agentDir: profile, mask }))?.messages;
	expect(await preview(agentDir)).toEqual([]);
	await recordRestartSeedProvenance(agentDir, details, header.id, seed, content);
	expect(await readEmbeddedTranscriptHistory(file)).toMatchObject({ messages: [], restartSeedOmitted: true });
	expect(await preview(directory)).toEqual([]);
	expect(await preview(agentDir)).toMatchObject([{ role: "custom", customType: seed.customType, content }]);
	const unrelated = new SecretObfuscator([{ type: "plain", content: "UnrelatedCanary8Q1" }]);
	expect(await preview(agentDir, unrelated)).toMatchObject([{ content }]);
	expect(await preview(agentDir, new SecretObfuscator([{ type: "plain", content }]))).toEqual([]);

	const anchored = new SecretObfuscator([{ type: "regex", content: `^${content}$` }]);
	const prefixed = `prefix ${content}`;
	expect(anchored.obfuscate(prefixed)).toBe(prefixed);
	const rejected = await readEmbeddedTranscriptHistory(file, undefined, { agentDir, mask: anchored });
	expect(rejected).toMatchObject({ messages: [], restartSeedOmitted: true });
	expect(anchored.obfuscate(prefixed)).toBe(prefixed);

	const learned = new SecretObfuscator([{ type: "regex", content: "^RequestCanary$" }]);
	expect(await preview(agentDir, learned)).toMatchObject([{ content }]);
	const placeholder = learned.obfuscate("RequestCanary");
	expect(placeholder).not.toBe("RequestCanary");
	expect(await preview(agentDir, learned)).toEqual([]);
	expect(learned.deobfuscate(placeholder)).toBe("RequestCanary");

	const next = { type: "message", id: "next", parentId: seed.id, timestamp: "0", message: user("continue") };
	const sibling = { ...next, id: "other", parentId: null, message: user("independent") };
	await Bun.write(file, `${[header, seed, sibling, next].map(row => JSON.stringify(row)).join("\n")}\n`);
	const partial = await readEmbeddedTranscriptHistory(file);
	expect(partial?.restartSeedOmitted).toBe(true);
	expect(texts(partial!.messages)).toEqual(["continue"]);
	const other = await readEmbeddedTranscriptHistory(file, { entryId: sibling.id, whenTail: next.id });
	expect(other?.restartSeedOmitted).toBeUndefined();
	expect(texts(other!.messages)).toEqual(["independent"]);
	const complete = await readEmbeddedTranscriptHistory(file, undefined, { agentDir, mask: undefined });
	expect(complete?.restartSeedOmitted).toBeUndefined();
	expect(complete?.messages).toMatchObject([{ content }, user("continue")]);

	const forged = { ...seed, content: "forged request" };
	await Bun.write(file, `${[header, forged, next].map(row => JSON.stringify(row)).join("\n")}\n`);
	expect(texts((await preview(agentDir))!)).toEqual(["continue"]);
});

test("shows a saved position only while the tail it was saved with is still the newest entry", async () => {
	const { file, first, second } = await transcript();
	const exact = await readEmbeddedTranscriptHistory(file, { entryId: first, whenTail: second });
	expect(exact?.leafId).toBe(first);
	expect(texts(exact!.messages)).toEqual(["first"]);
	// Another surface appended after the save: the newest entry wins, as reopening would.
	const moved = await readEmbeddedTranscriptHistory(file, { entryId: first, whenTail: "an-older-tail" });
	expect(moved?.leafId).toBe(second);
	// A view saved before tails were recorded, at what is still the newest entry, is shown exactly.
	expect((await readEmbeddedTranscriptHistory(file, { entryId: second }))?.leafId).toBe(second);
	// An unknown target falls back to the newest entry instead of failing.
	expect((await readEmbeddedTranscriptHistory(file, { entryId: "missing", whenTail: second }))?.leafId).toBe(second);
});

test("keeps a deliberate empty selection saved against the current tail", async () => {
	const { file, second } = await transcript();
	const history = await readEmbeddedTranscriptHistory(file, { entryId: null, whenTail: second });
	expect(history).toMatchObject({ tail: second, leafId: null, messages: [] });
});

for (const [problem, parentId] of [
	["a missing ancestor", "missing"],
	["an empty parentId", ""],
	["a whitespace-only parentId", "   "],
	["a self-loop", "middle"],
	["a two-node cycle", "leaf"],
] as const) {
	async function brokenBranch() {
		const { file, first } = await transcript();
		const middle = { type: "message", id: "middle", parentId, timestamp: "0", message: user("middle") };
		const leaf = { type: "message", id: "leaf", parentId: middle.id, timestamp: "0", message: user("leaf") };
		await fs.appendFile(file, `${JSON.stringify(middle)}\n${JSON.stringify(leaf)}\n`);
		return { file, first, leaf };
	}

	test(`has nothing to show when the newest branch has ${problem}`, async () => {
		const { file } = await brokenBranch();
		expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
	});

	test(`has nothing to show when the restored branch has ${problem} despite a healthy tail`, async () => {
		const { file, first, leaf } = await brokenBranch();
		const tail = { type: "message", id: "healthy", parentId: first, timestamp: "0", message: user("healthy") };
		await fs.appendFile(file, `${JSON.stringify(tail)}\n`);
		expect(await readEmbeddedTranscriptHistory(file, { entryId: leaf.id, whenTail: tail.id })).toBeUndefined();
	});
}

test("has nothing to show for a missing or unreadable transcript", async () => {
	const { directory } = await transcript();
	expect(await readEmbeddedTranscriptHistory(path.join(directory, "absent.jsonl"))).toBeUndefined();
	const garbage = path.join(directory, "garbage.jsonl");
	await Bun.write(garbage, "not a transcript\n");
	expect(await readEmbeddedTranscriptHistory(garbage)).toBeUndefined();
});

test("has nothing to show for a transcript beyond the eager-read cap", async () => {
	const { file } = await transcript();
	await fs.truncate(file, RESUME_TRANSCRIPT_MAX_BYTES + 1);
	expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
});

test.skipIf(process.platform === "win32")("has nothing to show for a FIFO without blocking", async () => {
	const { directory } = await transcript();
	const fifo = path.join(directory, "pipe.jsonl");
	expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
	expect(await readEmbeddedTranscriptHistory(fifo)).toBeUndefined();
});

test("has nothing to show for a v1 transcript whose entry ids are not stable", async () => {
	const { directory } = await transcript();
	const legacy = path.join(directory, "legacy-v1.jsonl");
	await Bun.write(
		legacy,
		`${JSON.stringify({ type: "session", id: "legacy-v1", timestamp: "0", cwd: directory })}\n${JSON.stringify({ type: "message", timestamp: "0", message: user("old") })}\n`,
	);
	expect(await readEmbeddedTranscriptHistory(legacy)).toBeUndefined();
});

test.each(["message", "ttsr_injection"])("has nothing to show for a malformed %s entry", async type => {
	const { directory } = await transcript();
	const malformed = path.join(directory, "malformed-message.jsonl");
	await Bun.write(
		malformed,
		`${JSON.stringify({ type: "session", version: 5, id: "malformed", timestamp: "0", cwd: directory })}\n${JSON.stringify({ type, id: "broken", parentId: null, timestamp: "0" })}\n`,
	);
	expect(await readEmbeddedTranscriptHistory(malformed)).toBeUndefined();
});

test.each([
	["entry_patch with a non-object message", { type: "entry_patch", entryId: "first", patch: { message: "new" } }],
	["entry_patch without an entry id", { type: "entry_patch", patch: { message: user("new") } }],
	["header_patch with a non-string title", { type: "header_patch", patch: { title: 1 } }],
	["header_patch without a patch", { type: "header_patch" }],
])("has nothing to show for a malformed %s", async (_name, patch) => {
	const { directory } = await transcript();
	const file = path.join(directory, "malformed-patch.jsonl");
	const header = { type: "session", version: 5, id: "patched", timestamp: "0", cwd: directory };
	const first = { type: "message", id: "first", parentId: null, timestamp: "0", message: user("first") };
	const write = (record: object) =>
		Bun.write(file, `${[header, first, record].map(line => JSON.stringify(line)).join("\n")}\n`);
	await write({ type: "entry_patch", entryId: "first", patch: { message: user("edited") } });
	expect(texts((await readEmbeddedTranscriptHistory(file))!.messages)).toEqual(["edited"]);
	await write(patch);
	expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
});

test("has nothing to show when any non-empty line is not valid JSON", async () => {
	const { directory } = await transcript();
	const header = { type: "session", version: 5, id: "damaged", timestamp: "0", cwd: directory };
	const first = { type: "message", id: "first", parentId: null, timestamp: "0", message: user("first") };
	const second = { type: "message", id: "second", parentId: "first", timestamp: "0", message: user("second") };
	const lines = [header, first, second].map(record => JSON.stringify(record));
	const cases: Array<{ name: string; content: string }> = [
		{ name: "torn-last-line", content: [lines[0], lines[1], lines[2].slice(0, -1)].join("\n") },
		{ name: "corrupt-middle-line", content: [lines[0], lines[1], "{bad json}", lines[2]].join("\n") },
		{ name: "trailing-junk", content: [lines[0], lines[1], lines[2], "not json"].join("\n") },
		{
			name: "trailing-junk-after-record",
			content: [lines[0], lines[1], `${lines[2]} trailing`].join("\n"),
		},
	];
	for (const { name, content } of cases) {
		const file = path.join(directory, `${name}.jsonl`);
		await Bun.write(file, `${content}\n`);
		expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
	}
});

test("refuses malformed or misplaced patches instead of showing stale history", async () => {
	const { directory } = await transcript();
	const header = { type: "session", version: 5, id: "patched", timestamp: "0", cwd: directory };
	const first = { type: "message", id: "first", parentId: null, timestamp: "0", message: user("before") };
	const custom = { type: "custom", id: "metadata", parentId: "first", timestamp: "0", customType: "metadata" };
	const headerPatch = { type: "header_patch", patch: { title: "renamed" } };
	const entryPatch = { type: "entry_patch", entryId: "first", patch: { message: user("after") } };
	const cases = {
		nonRecordMessage: [header, first, { ...entryPatch, patch: { message: "broken" } }],
		unknownField: [header, first, { ...entryPatch, patch: { parentId: null } }],
		blankTarget: [header, first, { ...entryPatch, entryId: "   " }],
		missingTarget: [header, first, { ...entryPatch, entryId: "missing" }],
		nonMessageTarget: [header, first, custom, { ...entryPatch, entryId: custom.id }],
		beforeTarget: [header, entryPatch, first],
		invalidTitle: [header, first, { ...headerPatch, patch: { title: false } }],
		beforeHeader: [headerPatch, header, first],
		legacyVersion: [{ ...header, version: 3 }, first, entryPatch],
	};
	for (const [name, records] of Object.entries(cases)) {
		const file = path.join(directory, `${name}.jsonl`);
		await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
		expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
	}
});

test("applies valid append-only patches once", async () => {
	const { directory } = await transcript();
	const file = path.join(directory, "patched.jsonl");
	const header = { type: "session", version: 5, id: "patched", timestamp: "0", cwd: directory };
	const first = { type: "message", id: "first", parentId: null, timestamp: "0", message: user("before") };
	const headerPatch = { type: "header_patch", patch: { title: "renamed" } };
	const entryPatch = { type: "entry_patch", entryId: "first", patch: { message: user("after") } };
	await Bun.write(
		file,
		`${[header, first, headerPatch, entryPatch].map(record => JSON.stringify(record)).join("\n")}\n`,
	);
	const history = await readEmbeddedTranscriptHistory(file);
	expect(history).toMatchObject({ sessionId: "patched", tail: "first", leafId: "first" });
	expect(texts(history!.messages)).toEqual(["after"]);
});

test("has nothing to show for a message that is not a valid built-in AgentMessage", async () => {
	const { directory } = await transcript();
	const header = { type: "session", version: 5, id: "malformed-message", timestamp: "0", cwd: directory };
	const messages = [
		{ role: "assistant", timestamp: 1 },
		{ role: "assistant", content: [], timestamp: 1 },
		{ role: "assistant", content: "text", timestamp: 1 },
		{ role: "user", content: [null], timestamp: 1 },
		{ role: "user", content: [{ type: "text", text: 1 }], timestamp: 1 },
		{ role: "user", content: 1, timestamp: 1 },
		{ role: "toolResult", content: [], timestamp: 1 },
		{
			role: "toolResult",
			toolCallId: "call",
			toolName: "bash",
			isError: false,
			content: [null],
			timestamp: 1,
		},
		{ role: "user", content: "missing timestamp" },
		{ role: "user", content: "infinite timestamp", timestamp: "INFINITE" },
	];
	for (const [index, message] of messages.entries()) {
		const file = path.join(directory, `malformed-message-${index}.jsonl`);
		const entry = { type: "message", id: "broken", parentId: null, timestamp: "0", message };
		// JSON.stringify cannot write a number that parses to Infinity.
		const content = [header, entry].map(record => JSON.stringify(record).replace('"INFINITE"', "1e999")).join("\n");
		await Bun.write(file, `${content}\n`);
		expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
	}
});

test("validates every custom_message block before returning history", async () => {
	const { file, second } = await transcript();
	const prefix = await Bun.file(file).text();
	const entry = {
		type: "custom_message",
		id: "note",
		parentId: second,
		timestamp: "2026-01-01T00:00:00Z",
		customType: "note",
		display: true,
	};
	const blocks = [
		{ type: "text", text: "note" },
		{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
	];
	for (const content of ["note", blocks]) {
		await Bun.write(file, `${prefix}\n${JSON.stringify({ ...entry, content })}\n`);
		expect((await readEmbeddedTranscriptHistory(file))?.messages.at(-1)).toMatchObject({ role: "custom", content });
	}
	await Bun.write(file, `${prefix}\n${JSON.stringify({ ...entry, content: [null] })}\n`);
	expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
});

test("keeps valid built-in messages and app extension roles but rejects a malformed assistant block", async () => {
	const { directory } = await transcript();
	const header = { type: "session", version: 5, id: "valid-messages", timestamp: "0", cwd: directory };
	const toolCall = { type: "toolCall", id: "call", name: "bash" };
	const assistantContent: unknown[] = [
		{ type: "text", text: "hi" },
		{ type: "thinking", thinking: "why" },
		{ type: "redactedThinking", data: "redacted" },
		{ ...toolCall, arguments: { command: "ls" } },
	];
	const messages = [
		{ role: "user", content: "hello", timestamp: 1 },
		{ role: "developer", content: [{ type: "text", text: "dev" }], timestamp: 1 },
		{
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "test-model",
			stopReason: "toolUse",
			usage: {
				input: 1,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			content: assistantContent,
			timestamp: 1,
		},
		{
			role: "toolResult",
			toolCallId: "call",
			toolName: "bash",
			content: [
				{ type: "text", text: "ok" },
				{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
			],
			isError: false,
			timestamp: 1,
		},
		{ role: "custom", customType: "note", content: "custom", display: true, timestamp: 1 },
		{ role: "appArtifact", content: { id: "artifact-1" }, timestamp: 1 },
	];
	const file = path.join(directory, "valid-messages.jsonl");
	const entries = messages.map((message, index) => ({
		type: "message",
		id: `message-${index}`,
		parentId: index === 0 ? null : `message-${index - 1}`,
		timestamp: "0",
		message,
	}));
	await Bun.write(file, `${[header, ...entries].map(record => JSON.stringify(record)).join("\n")}\n`);
	const history = await readEmbeddedTranscriptHistory(file);
	expect<unknown>(history?.messages).toEqual(messages);

	assistantContent[assistantContent.length - 1] = toolCall;
	await Bun.write(file, `${[header, ...entries].map(record => JSON.stringify(record)).join("\n")}\n`);
	expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
});

test("has nothing to show for a record type the strict resume schema does not recognize", async () => {
	const { directory } = await transcript();
	const header = { type: "session", version: 5, id: "unknown-record", timestamp: "0", cwd: directory };
	const first = { type: "message", id: "first", parentId: null, timestamp: "0", message: user("first") };
	const unknown = { type: "future_entry", id: "future", parentId: "first", timestamp: "0" };
	const file = path.join(directory, "unknown-record.jsonl");
	await Bun.write(file, `${[header, first, unknown].map(record => JSON.stringify(record)).join("\n")}\n`);
	expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
});

test("topology previews follow an unknown parent without exposing its payload or accepting corrupt entries", async () => {
	const { file, second } = await transcript();
	const before = await Bun.file(file).text();
	const opaque = { type: "future_entry", id: "future", parentId: second, timestamp: "0", message: user("hidden") };
	const last = { type: "message", id: "last", parentId: "future", timestamp: "1", message: user("continued") };
	const preview = () => readEmbeddedTranscriptHistory(file, undefined, undefined, { unknownEntries: "topology" });
	const contents = `${before}${JSON.stringify(opaque)}\n${JSON.stringify(last)}\n`;
	await Bun.write(file, contents);
	const history = await preview();
	expect(history).toMatchObject({ tail: "last", leafId: "last", unknownEntries: true });
	expect(texts(history!.messages)).toEqual(["first", "second", "continued"]);
	expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
	expect(await Bun.file(file).text()).toBe(contents);
	for (const patch of [
		{ type: " " },
		{ type: "model_change" },
		{ type: "message", message: null },
		{ parentId: "missing" },
		{ parentId: "last" },
		{ parentId: 1 },
		{ timestamp: null },
		{ id: second },
	]) {
		await Bun.write(file, `${before}${JSON.stringify({ ...opaque, ...patch })}\n${JSON.stringify(last)}\n`);
		expect(await preview()).toBeUndefined();
	}
});

test("has nothing to show for excessive blank lines or record counts", async () => {
	const { directory } = await transcript();
	const header = { type: "session", version: 5, id: "bounded", timestamp: "0", cwd: directory };
	const blanks = path.join(directory, "blanks.jsonl");
	await Bun.write(blanks, `${JSON.stringify(header)}\n${"\n".repeat(STRICT_SESSION_MAX_EMPTY_LINES + 1)}`);
	expect(await readEmbeddedTranscriptHistory(blanks)).toBeUndefined();
	const records = path.join(directory, "records.jsonl");
	const patch = `${JSON.stringify({ type: "header_patch", patch: { title: "bounded" } })}\n`;
	const atLimit = `${JSON.stringify(header)}\n${patch.repeat(STRICT_SESSION_MAX_RECORDS - 1)}`;
	await Bun.write(records, atLimit);
	expect(await readEmbeddedTranscriptHistory(records)).toBeDefined();
	await Bun.write(records, atLimit + patch);
	expect(await readEmbeddedTranscriptHistory(records)).toBeUndefined();
});

test("refuses excessive JSON structure before parsing a preview record", async () => {
	const { directory } = await transcript();
	const file = path.join(directory, "structure.jsonl");
	const header = { type: "session", version: 5, id: "structure", timestamp: "0", cwd: directory };
	const prefix = `${JSON.stringify(header).slice(0, -1)},"extra":`;
	const nested = (depth: number) => `${"[".repeat(depth)}0${"]".repeat(depth)}`;
	const width = STRICT_SESSION_MAX_RECORD_SLOTS - Object.keys(header).length - 1;
	for (const value of [`[${"0,".repeat(width - 1)}0]`, nested(STRICT_SESSION_MAX_DEPTH - 1)]) {
		await Bun.write(file, `${prefix}${value}}\n`);
		expect(await readEmbeddedTranscriptHistory(file)).toBeDefined();
	}
	for (const value of [
		`[${"0,".repeat(width)}0]`,
		`{${'"k":0,'.repeat(width)}"k":0}`,
		nested(STRICT_SESSION_MAX_DEPTH),
	]) {
		const record = `${prefix}${value}}`;
		// A syntax error at the end must not reach JSON.parse ahead of the structural refusal.
		expect(() => parseStoredSessionEntriesStrict(`${record}!`)).toThrow(RangeError);
		await Bun.write(file, `${record}\n`);
		expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
	}
});

test("counts only JSON structure outside escaped strings", async () => {
	const { directory } = await transcript();
	const file = path.join(directory, "literal.jsonl");
	const header = { type: "session", version: 5, id: "literal", timestamp: "0", cwd: directory };
	const text = `"${"[{".repeat(STRICT_SESSION_MAX_DEPTH)}${",".repeat(STRICT_SESSION_MAX_RECORD_SLOTS)}\\`;
	const entry = { type: "message", id: "first", parentId: null, timestamp: "0", message: user(text) };
	await Bun.write(file, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
	expect(texts((await readEmbeddedTranscriptHistory(file))!.messages)).toEqual([text]);
	const wide = `[${"0,".repeat(STRICT_SESSION_MAX_RECORD_SLOTS)}0]`;
	const later = `${JSON.stringify(entry).slice(0, -1)},"extra":${wide}}`;
	await Bun.write(file, `${JSON.stringify(header)}\n${later}\n`);
	expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
});

test("preserves a valid external entry ID containing spaces", async () => {
	const { directory } = await transcript();
	const file = path.join(directory, "external.jsonl");
	const header = { type: "session", version: 5, id: "external", timestamp: "0", cwd: directory };
	const entry = { type: "message", id: "turn 1", parentId: null, timestamp: "0", message: user("first") };
	await Bun.write(file, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
	expect(await readEmbeddedTranscriptHistory(file)).toMatchObject({ tail: "turn 1", leafId: "turn 1" });
});

test("has nothing to show when a later entry has a missing, blank, or duplicate id", async () => {
	const { directory } = await transcript();
	const header = { type: "session", version: 5, id: "malformed-entry", timestamp: "0", cwd: directory };
	const first = { type: "message", id: "first", parentId: null, timestamp: "0", message: user("first") };
	const entries = [
		{ type: "custom", parentId: "first", timestamp: "0", customType: "missing-id" },
		{ type: "message", id: "   ", parentId: "first", timestamp: "0", message: user("blank-id") },
		{ type: "message", id: "first", parentId: "first", timestamp: "0", message: user("duplicate-id") },
	];
	for (const [index, entry] of entries.entries()) {
		const file = path.join(directory, `malformed-entry-${index}.jsonl`);
		await Bun.write(file, `${[header, first, entry].map(record => JSON.stringify(record)).join("\n")}\n`);
		expect(await readEmbeddedTranscriptHistory(file)).toBeUndefined();
	}
});

test("a view saved before tails were recorded lands on what was appended after it, but keeps another branch", async () => {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-embedding-history-legacy-")));
	const cwd = path.join(directory, "project");
	const agentDir = path.join(directory, "agent");
	await fs.mkdir(cwd);
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	const root = manager.appendMessage(user("root"));
	const older = manager.appendMessage(user("older revision"));
	// A newer revision branches from the root; the app was last shown the older one.
	manager.branch(root);
	const newer = manager.appendMessage(user("newer revision"));
	// Then something continued the newest branch.
	const continued = manager.appendMessage(user("continued"));
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile()!;
	await manager.close();
	// The saved position is an ancestor of the newest entry: the app was at what was then the
	// end, and the continuation came after it, so it is shown.
	const advanced = await readEmbeddedTranscriptHistory(file, { entryId: newer });
	expect(advanced?.leafId).toBe(continued);
	expect(texts(advanced!.messages)).toEqual(["root", "newer revision", "continued"]);
	// The empty root is an ancestor of everything: the same rule applies.
	expect((await readEmbeddedTranscriptHistory(file, { entryId: null }))?.leafId).toBe(continued);
	// A saved position on another branch was a deliberate choice: shown exactly.
	const kept = await readEmbeddedTranscriptHistory(file, { entryId: older });
	expect(kept?.leafId).toBe(older);
	expect(texts(kept!.messages)).toEqual(["root", "older revision"]);
});
