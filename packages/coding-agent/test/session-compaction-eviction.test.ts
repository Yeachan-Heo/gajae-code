import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import type { AssistantMessage, TextContent, ToolCall, UserMessage } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai";
import { createAppendOnlyContextManager } from "@gajae-code/coding-agent/append-only-mode";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import {
	type ColdSpillRef,
	type CustomMessageEntry,
	SessionManager,
	type SessionMessageEntry,
} from "@gajae-code/coding-agent/session/session-manager";
import { MemorySessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import { getBlobsDir } from "@gajae-code/utils";

const TURN_PAYLOAD_CHARS = 200_000;
const ONE_MIB_CHARS = 1_048_576;
const REF_BOUND = 8_000;
const BASE = 200_000;
const EXPLICIT_SMALL_BOUND = 100_000;
const CHUNK_CHARS = 500;
const CHUNKS_PER_TURN = Math.ceil(TURN_PAYLOAD_CHARS / CHUNK_CHARS);

function chunkedText(prefix: string): Array<{ type: "text"; text: string }> {
	return Array.from({ length: CHUNKS_PER_TURN }, (_, index) => ({
		type: "text" as const,
		text: `${prefix}-${index}-${"x".repeat(CHUNK_CHARS)}`,
	}));
}

function userMessage(text: string): UserMessage {
	return { role: "user", content: chunkedText(text), timestamp: Date.now() };
}

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: `${text}:thinking`, thinkingSignature: "sig" },
			{ type: "redactedThinking", data: `${text}:redacted` },
			...chunkedText(text),
			{
				type: "toolCall",
				id: `tool-${text.slice(0, 12)}`,
				name: "apply_patch",
				arguments: { patch: chunkedText(text) },
			},
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		stopReason: "stop",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

function smallAssistantMessage(text: string): AssistantMessage {
	return { ...assistantMessage("small"), content: [{ type: "text", text }] };
}

function buildLargeSession(
	turns: number,
	persisted: boolean,
): {
	session: SessionManager;
	firstKeptEntryId: string;
	oldEntryId: string;
	oldAssistantEntryId: string;
	oldNeedle: string;
	before: number;
} {
	const storage = new MemorySessionStorage();
	const session = persisted
		? SessionManager.create("/cwd", "/sessions", storage)
		: SessionManager.inMemory("/cwd", storage);
	let firstKeptEntryId = "";
	let oldEntryId = "";
	let oldNeedle = "";
	let oldAssistantEntryId = "";
	for (let i = 0; i < turns; i++) {
		const needle = `needle-${i}`;
		const isTail = i >= turns - 2;
		const userId = session.appendMessage(
			isTail ? { role: "user", content: needle, timestamp: Date.now() } : userMessage(needle),
		);
		const assistantId = session.appendMessage(
			isTail ? smallAssistantMessage(`assistant-${i}-${needle}`) : assistantMessage(`assistant-${i}-${needle}`),
		);
		if (i === 0) {
			oldEntryId = userId;
			oldNeedle = needle;
			oldAssistantEntryId = assistantId;
		}
		if (i === turns - 2) firstKeptEntryId = userId;
	}
	const before = Math.max(session.hotRetainedMessageCharsForTests(), turns * TURN_PAYLOAD_CHARS * 2);
	return { session, firstKeptEntryId, oldEntryId, oldAssistantEntryId, oldNeedle, before };
}

function messageContentText(entry: SessionMessageEntry): string {
	const message = entry.message;
	if (!("content" in message)) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	return JSON.stringify(content);
}

function expectAssistantMetadata(message: SessionMessageEntry["message"]): void {
	expect(message.role).toBe("assistant");
	if (message.role !== "assistant") throw new Error("expected assistant message");
	expect(message.provider).toBe("anthropic");
	expect(message.model).toBe("test-model");
	expect(message.stopReason).toBe("stop");
	expect(message.usage).toEqual({
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
}

function coldSpillArgumentsSentinel(value: unknown): { refPath?: unknown; notice?: unknown } {
	expect(value).toBeObject();
	const sentinel = value as Record<string, unknown>;
	expect(sentinel.__gjcColdSpillArguments).toBe(true);
	return sentinel;
}

function residentTextSentinel(value: unknown): { kind?: unknown; ref?: unknown } {
	expect(value).toBeObject();
	const sentinel = value as Record<string, unknown>;
	expect(sentinel.__gjcResidentBlob).toBe(true);
	expect(sentinel.kind).toBe("text");
	return sentinel;
}

function toolCallArguments(entry: SessionMessageEntry): unknown {
	const message = entry.message;
	const content = "content" in message && Array.isArray(message.content) ? message.content : [];
	const toolCall = content.find((block): block is ToolCall => block.type === "toolCall");
	expect(toolCall).toBeDefined();
	return toolCall?.arguments;
}

function buildResidentColdToolArgumentSession(): {
	session: SessionManager;
	oldAssistantEntryId: string;
	firstKeptEntryId: string;
	compactionEntryId: string;
	largeArgument: string;
} {
	const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
	const largeArgument = `resident-argument-${"z".repeat(17_000)}`;
	const oldAssistantEntryId = session.appendMessage({
		...assistantMessage("resident-cold-tool"),
		content: [
			{
				type: "toolCall",
				id: "resident-cold-tool",
				name: "resident_cold_tool",
				arguments: {
					payload: largeArgument,
					filler: Array.from({ length: 180 }, (_, index) => `filler-${index}`),
				},
			},
		],
	});
	const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
	const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
	return { session, oldAssistantEntryId, firstKeptEntryId, compactionEntryId, largeArgument };
}
function buildSelfContainedColdToolArgumentSession(): {
	session: SessionManager;
	oldAssistantEntryId: string;
	firstKeptEntryId: string;
	compactionEntryId: string;
	argumentPayload: Array<{ index: number; text: string }>;
} {
	const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
	const argumentPayload = Array.from({ length: 180 }, (_, index) => ({ index, text: `self-contained-${index}` }));
	const oldAssistantEntryId = session.appendMessage({
		...assistantMessage("self-contained-cold-tool"),
		content: [
			{
				type: "toolCall",
				id: "self-contained-cold-tool",
				name: "self_contained_cold_tool",
				arguments: {
					payload: argumentPayload,
				},
			},
		],
	});
	const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
	const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
	return { session, oldAssistantEntryId, firstKeptEntryId, compactionEntryId, argumentPayload };
}

function expectToolArgumentArrayPayload(
	entry: SessionMessageEntry,
	expected: Array<{ index: number; text: string }>,
): void {
	const args = toolCallArguments(entry);
	expect(args).toBeObject();
	expect((args as { payload?: unknown }).payload).toEqual(expected);
}

function expectToolArgumentPayload(entry: SessionMessageEntry, expected: string): void {
	const args = toolCallArguments(entry);
	expect(args).toBeObject();
	expect((args as { payload?: unknown }).payload).toBe(expected);
}
function expectNoResidentSentinel(value: unknown): void {
	expect(JSON.stringify(value)).not.toContain("__gjcResidentBlob");
}

function expectColdBlobSentinelFree(ref: ColdSpillRef, expected: unknown): void {
	const blobPath = path.join(getBlobsDir(), ref.sha256);
	const text = fs.readFileSync(blobPath, "utf8");
	expect(text).toBe(JSON.stringify(expected));
	expect(text).not.toContain("__gjcResidentBlob");
}

function buildMixedResidentAggregateToolArgumentSession(persisted: boolean): {
	session: SessionManager;
	oldAssistantEntryId: string;
	firstKeptEntryId: string;
	compactionEntryId: string;
	residentPayload: string;
	aggregatePayload: Array<{ index: number; text: string }>;
	before: number;
} {
	const storage = new MemorySessionStorage();
	const session = persisted
		? SessionManager.create("/cwd", "/sessions", storage)
		: SessionManager.inMemory("/cwd", storage);
	const residentPayload = `mixed-resident-argument-${"r".repeat(17_000)}`;
	const aggregatePayload = Array.from({ length: 20_000 }, (_, index) => ({
		index,
		text: `mixed-small-${index}-${"a".repeat(80)}`,
	}));
	const oldAssistantEntryId = session.appendMessage({
		...assistantMessage("mixed-resident-aggregate"),
		content: [
			{
				type: "toolCall",
				id: "mixed-resident-aggregate",
				name: "mixed_resident_aggregate",
				customWireName: "wire_mixed_resident_aggregate",
				arguments: {
					resident: { nested: residentPayload },
					aggregate: aggregatePayload,
				},
			},
		],
	});
	const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
	const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
	const before = session.hotRetainedMessageCharsForTests();
	return {
		session,
		oldAssistantEntryId,
		firstKeptEntryId,
		compactionEntryId,
		residentPayload,
		aggregatePayload,
		before,
	};
}

describe("SessionManager compacted cold-spill eviction", () => {
	for (const persisted of [false, true]) {
		it(`evicts compacted hot payloads without bulk materialization (${persisted ? "persisted" : "memory"})`, () => {
			const { session, firstKeptEntryId, oldEntryId, oldNeedle, before } = buildLargeSession(10, persisted);
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			const after = session.hotRetainedMessageCharsForTests();

			expect(result.evictedEntries).toBeGreaterThanOrEqual(0);
			expect(result.payloadRefs).toBeGreaterThanOrEqual(0);
			expect(after).toBeLessThan(ONE_MIB_CHARS);
			expect(after).toBeLessThan(before * 0.05);
			expect(result.coldSpillReadCount).toBe(0);
			expect(result.residentTextReadCount).toBe(0);
			expect(result.residentImageReadCount).toBe(0);

			const statsAfterEvict = session.getObservabilityStatsForTests();
			expect(statsAfterEvict.publicMaterializerCallCount).toBe(0);
			expect(statsAfterEvict.getEntryMaterializerCallCount).toBe(0);
			expect(statsAfterEvict.getBranchMaterializerCallCount).toBe(0);
			expect(statsAfterEvict.getEntriesMaterializerCallCount).toBe(0);
			expect(statsAfterEvict.materializedEntriesCachePopulateCount).toBe(0);

			const context = session.buildSessionContext();
			expect(JSON.stringify(context.messages)).toContain("summary");
			expect(JSON.stringify(context.messages)).not.toContain("Compacted history content evicted");
			const statsAfterContext = session.getObservabilityStatsForTests();
			expect(statsAfterContext.materializedEntriesCachePopulateCount).toBe(0);
			expect(statsAfterContext.coldSpillReadCount).toBe(0);
			expect(statsAfterContext.pathOnlyContextBuildCount).toBe(1);

			const fidelity = session.getEntryForFidelity(oldEntryId) as SessionMessageEntry;
			expect(messageContentText(fidelity)).toContain(oldNeedle);

			const second = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			expect(second.evictedEntries).toBe(0);
			expect(second.alreadyEvictedEntries).toBeGreaterThanOrEqual(0);
		});
	}

	it("keeps hot chars bounded with explicit 10-turn and 50-turn scaling constants", () => {
		const ten = buildLargeSession(10, false);
		const tenCompactionEntryId = ten.session.appendCompaction("summary", "short", ten.firstKeptEntryId, 123);
		const tenResult = ten.session.evictCompactedContent(ten.firstKeptEntryId, tenCompactionEntryId);
		const after10 = ten.session.hotRetainedMessageCharsForTests();
		expect(after10).toBeLessThanOrEqual(BASE + 10 * REF_BOUND);
		expect(tenResult.coldSpillReadCount).toBe(0);
		const tenContext = ten.session.buildSessionContext();
		expect(JSON.stringify(tenContext.messages)).toContain("summary");
		expect(ten.session.getObservabilityStatsForTests().coldSpillReadCount).toBe(0);
		expect(messageContentText(ten.session.getEntryForFidelity(ten.oldEntryId) as SessionMessageEntry)).toContain(
			ten.oldNeedle,
		);

		const fifty = buildLargeSession(50, false);
		const fiftyCompactionEntryId = fifty.session.appendCompaction("summary", "short", fifty.firstKeptEntryId, 123);
		const fiftyResult = fifty.session.evictCompactedContent(fifty.firstKeptEntryId, fiftyCompactionEntryId);
		const after50 = fifty.session.hotRetainedMessageCharsForTests();
		expect(after50).toBeLessThanOrEqual(BASE + 50 * REF_BOUND);
		expect(after50 - after10).toBeLessThan(EXPLICIT_SMALL_BOUND);
		expect(fifty.before).toBeGreaterThanOrEqual(10_000_000);
		expect(after50).toBeLessThan(ONE_MIB_CHARS);
		expect(after50).toBeLessThan(fifty.before * 0.05);
		expect(fiftyResult.coldSpillReadCount).toBe(0);
		const fiftyContext = fifty.session.buildSessionContext();
		expect(JSON.stringify(fiftyContext.messages)).toContain("summary");
		expect(fifty.session.getObservabilityStatsForTests().coldSpillReadCount).toBe(0);
		expect(messageContentText(fifty.session.getEntryForFidelity(fifty.oldEntryId) as SessionMessageEntry)).toContain(
			fifty.oldNeedle,
		);
	});

	for (const flow of ["manual", "auto"] as const) {
		it(`runs deterministic ${flow} compaction rebuild flow without public materializers`, () => {
			const { session, firstKeptEntryId } = buildLargeSession(10, false);
			const getEntriesSpy = vi.spyOn(session, "getEntries");
			const getBranchSpy = vi.spyOn(session, "getBranch");
			const getEntrySpy = vi.spyOn(session, "getEntry");
			try {
				const beforeAppend = session.getObservabilityStatsForTests();
				const compactionEntryId = session.appendCompaction(
					`${flow} deterministic summary`,
					"short",
					firstKeptEntryId,
					123,
				);
				const eviction = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
				expect(eviction.coldSpillWriteCount).toBeGreaterThan(0);
				expect(eviction.coldSpillReadCount).toBe(0);
				expect(eviction.residentTextReadCount).toBe(0);
				expect(eviction.residentImageReadCount).toBe(0);

				const afterEviction = session.getObservabilityStatsForTests();
				expect(getEntriesSpy).not.toHaveBeenCalled();
				expect(getBranchSpy).not.toHaveBeenCalled();
				expect(getEntrySpy).not.toHaveBeenCalled();
				expect(afterEviction.publicMaterializerCallCount).toBe(beforeAppend.publicMaterializerCallCount);
				expect(afterEviction.getEntryMaterializerCallCount).toBe(beforeAppend.getEntryMaterializerCallCount);
				expect(afterEviction.getBranchMaterializerCallCount).toBe(beforeAppend.getBranchMaterializerCallCount);
				expect(afterEviction.getEntriesMaterializerCallCount).toBe(beforeAppend.getEntriesMaterializerCallCount);
				expect(afterEviction.materializedEntriesCachePopulateCount).toBe(
					beforeAppend.materializedEntriesCachePopulateCount,
				);

				const providerContext = session.buildSessionContext();
				const displayContext = session.buildSessionContext();
				expect(JSON.stringify(providerContext.messages)).toContain(`${flow} deterministic summary`);
				expect(JSON.stringify(displayContext.messages)).toContain(`${flow} deterministic summary`);
				const afterRebuild = session.getObservabilityStatsForTests();
				expect(afterRebuild.publicMaterializerCallCount).toBe(beforeAppend.publicMaterializerCallCount);
				expect(afterRebuild.getEntryMaterializerCallCount).toBe(beforeAppend.getEntryMaterializerCallCount);
				expect(afterRebuild.getBranchMaterializerCallCount).toBe(beforeAppend.getBranchMaterializerCallCount);
				expect(afterRebuild.getEntriesMaterializerCallCount).toBe(beforeAppend.getEntriesMaterializerCallCount);
				expect(afterRebuild.materializedEntriesCachePopulateCount).toBe(
					beforeAppend.materializedEntriesCachePopulateCount,
				);
				expect(afterRebuild.coldSpillReadCount).toBe(0);
				expect(afterRebuild.pathOnlyContextBuildCount).toBe(1);

				const compactionEntry = session.getEntryForFidelity(compactionEntryId);
				expect(compactionEntry?.type).toBe("compaction");
				expect(JSON.stringify(compactionEntry)).toContain(`${flow} deterministic summary`);
				expect(getEntriesSpy).not.toHaveBeenCalled();
			} finally {
				getEntriesSpy.mockRestore();
				getBranchSpy.mockRestore();
				getEntrySpy.mockRestore();
			}
		});
	}

	it("runs real AgentSession compaction post-append path without public materializers", async () => {
		const tempDir = path.join(os.tmpdir(), `gjc-agent-compaction-eviction-${Date.now()}-${Math.random()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		let authStorage: AuthStorage | undefined;
		try {
			const { session, firstKeptEntryId } = buildLargeSession(10, false);
			session.appendCustomEntry("user_todo_edit", {
				phases: [
					{
						name: "phase",
						tasks: [
							{ content: "keep", status: "in_progress" },
							{ content: "strip", status: "completed" },
						],
					},
				],
			});
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			expect(model).toBeDefined();
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model: model!,
					systemPrompt: ["test"],
					tools: [],
				},
				appendOnlyContext: createAppendOnlyContextManager(model!.provider),
			});
			authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
			const agentSession = new AgentSession({
				agent,
				sessionManager: session,
				settings: Settings.isolated(),
				modelRegistry: new ModelRegistry(authStorage),
			});
			const appendOnly = agent.appendOnlyContext;
			expect(appendOnly).not.toBeUndefined();
			appendOnly?.syncMessages([{ role: "user", content: "compaction-provider-marker" }]);
			expect(appendOnly?.log.length).toBe(1);
			const getEntriesSpy = vi.spyOn(session, "getEntries");
			const getBranchSpy = vi.spyOn(session, "getBranch");
			const getEntrySpy = vi.spyOn(session, "getEntry");
			const getEntryForFidelitySpy = vi.spyOn(session, "getEntryForFidelity");
			try {
				const beforeAppend = session.getObservabilityStatsForTests();
				const compactionEntryId = session.appendCompaction(
					"agent deterministic summary",
					"short",
					firstKeptEntryId,
					123,
				);
				const compactionEntry = await agentSession.applyCompactionPostAppendForTests(
					compactionEntryId,
					firstKeptEntryId,
					false,
				);
				const afterPostAppend = session.getObservabilityStatsForTests();
				expect(appendOnly?.log.length).toBe(0);

				expect(compactionEntry?.type).toBe("compaction");
				expect(JSON.stringify(compactionEntry)).toContain("agent deterministic summary");
				expect(getEntryForFidelitySpy).toHaveBeenCalledTimes(1);
				expect(getEntryForFidelitySpy).toHaveBeenCalledWith(compactionEntryId);
				expect(getEntriesSpy).not.toHaveBeenCalled();
				expect(getBranchSpy).not.toHaveBeenCalled();
				expect(getEntrySpy).not.toHaveBeenCalled();
				expect(afterPostAppend.publicMaterializerCallCount).toBe(beforeAppend.publicMaterializerCallCount);
				expect(afterPostAppend.getEntryMaterializerCallCount).toBe(beforeAppend.getEntryMaterializerCallCount);
				expect(afterPostAppend.getBranchMaterializerCallCount).toBe(beforeAppend.getBranchMaterializerCallCount);
				expect(afterPostAppend.getEntriesMaterializerCallCount).toBe(beforeAppend.getEntriesMaterializerCallCount);
				expect(afterPostAppend.materializedEntriesCachePopulateCount).toBe(
					beforeAppend.materializedEntriesCachePopulateCount,
				);
				expect(afterPostAppend.coldSpillWriteCount).toBeGreaterThan(beforeAppend.coldSpillWriteCount);
				expect(agentSession.getTodoPhases()).toEqual([
					{ name: "phase", tasks: [{ content: "keep", status: "in_progress" }] },
				]);
			} finally {
				getEntriesSpy.mockRestore();
				getBranchSpy.mockRestore();
				getEntrySpy.mockRestore();
				getEntryForFidelitySpy.mockRestore();
				await agentSession.dispose();
				await agentSession.modelRegistry.dispose();
			}
		} finally {
			authStorage?.close();
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps a side branch rehydratable when active compaction is not on that branch", () => {
		const { session, firstKeptEntryId, oldEntryId, oldNeedle } = buildLargeSession(4, false);
		const sideLeaf = oldEntryId;
		const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		session.branch(sideLeaf);
		const context = session.buildSessionContext();
		expect(JSON.stringify(context.messages)).toContain(oldNeedle);
	});

	it("preserves OpenAI remote replacement provider payload on context build", () => {
		const { session, firstKeptEntryId } = buildLargeSession(4, false);
		const compactionEntryId = session.appendCompaction(
			"summary",
			"short",
			firstKeptEntryId,
			123,
			undefined,
			undefined,
			{
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [{ type: "message", id: "remote-1" }] },
			},
		);
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		const context = session.buildSessionContext();
		expect(JSON.stringify(context.messages)).toContain("openaiResponsesHistory");
	});

	it("materializes resident compaction provider-visible fields for replay context", () => {
		const { session, firstKeptEntryId } = buildLargeSession(4, false);
		const summary = `resident replay summary ${"s".repeat(17_000)}`;
		const encryptedContent = `resident encrypted ${"e".repeat(17_000)}`;
		const nestedText = `resident nested text ${"t".repeat(17_000)}`;
		const compactionEntryId = session.appendCompaction(
			summary,
			"short",
			firstKeptEntryId,
			123,
			undefined,
			undefined,
			{
				openaiRemoteCompaction: {
					provider: "openai-codex",
					replacementHistory: [
						{ type: "reasoning", encrypted_content: encryptedContent },
						{
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: nestedText }],
						},
					],
				},
			},
		);
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);

		const canonical = session.getCanonicalEntryForTests(compactionEntryId);
		expect(canonical?.type).toBe("compaction");
		if (canonical?.type !== "compaction") throw new Error("Expected compaction entry");
		expect(residentTextSentinel(canonical.summary).ref).toBeString();
		const remote = canonical.preserveData?.openaiRemoteCompaction;
		expect(remote).toBeObject();
		const replacementHistory = (remote as { replacementHistory?: unknown }).replacementHistory;
		expect(JSON.stringify(replacementHistory)).toContain("__gjcResidentBlob");

		const context = session.buildSessionContext();
		const compactionMessage = context.messages.find(message => message.role === "compactionSummary");
		expect(compactionMessage).toBeDefined();
		if (compactionMessage?.role !== "compactionSummary") {
			throw new Error("Expected compaction summary message");
		}
		expect(compactionMessage.summary).toBe(summary);
		expect(JSON.stringify(compactionMessage.providerPayload)).not.toContain("__gjcResidentBlob");
		expect(compactionMessage.providerPayload?.type).toBe("openaiResponsesHistory");
		const items =
			compactionMessage.providerPayload?.type === "openaiResponsesHistory"
				? compactionMessage.providerPayload.items
				: undefined;
		expect(items).toBeArray();
		expect(items?.[0]?.encrypted_content).toBe(encryptedContent);
		const messageItem = items?.[1] as { content?: Array<{ text?: unknown }> } | undefined;
		expect(messageItem?.content?.[0]?.text).toBe(nestedText);
	});

	it("materializes resident kept codex image turns in replay context", () => {
		const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
		const imageData = "A".repeat(4_096);
		session.appendMessage({ role: "user", content: "old", timestamp: 1 });
		const keptUserId = session.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "look" },
				{ type: "image", data: imageData, mimeType: "image/png" },
			],
			timestamp: 2,
		});
		session.appendCompaction("summary", "short", keptUserId, 123, undefined, undefined, {
			openaiRemoteCompaction: {
				provider: "openai-codex",
				replacementHistory: [{ type: "compaction", encrypted_content: "enc_123" }],
				compactionItem: { type: "compaction", encrypted_content: "enc_123" },
			},
		});

		const context = session.buildSessionContext();
		const serialized = JSON.stringify(context.messages);
		expect(serialized).toContain(imageData);
		expect(serialized).not.toContain("__gjcResidentBlob");
	});

	it("materializes resident branch summary text for replay context", () => {
		const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
		const anchor = session.appendMessage({ role: "user", content: "anchor", timestamp: Date.now() });
		const summary = `resident branch summary ${"b".repeat(17_000)}`;
		const summaryId = session.branchWithSummary(anchor, summary);
		const canonical = session.getCanonicalEntryForTests(summaryId);
		expect(canonical?.type).toBe("branch_summary");
		if (canonical?.type !== "branch_summary") throw new Error("Expected branch summary entry");
		expect(residentTextSentinel(canonical.summary).ref).toBeString();

		const context = session.buildSessionContext();
		const branchMessage = context.messages.find(message => message.role === "branchSummary");
		expect(branchMessage).toBeDefined();
		if (branchMessage?.role !== "branchSummary") {
			throw new Error("Expected branch summary message");
		}
		expect(branchMessage.summary).toBe(summary);
		expect(JSON.stringify(context.messages)).not.toContain("__gjcResidentBlob");
	});

	it("preserves assistant metadata and tool call identity in hot evicted entries", () => {
		const { session, firstKeptEntryId, oldAssistantEntryId } = buildLargeSession(4, false);
		const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);

		const hot = session.getCanonicalEntryForTests(oldAssistantEntryId) as SessionMessageEntry;
		expectAssistantMetadata(hot.message);
		expect(hot.evictedContent?.reason).toBe("compacted_history");
		const hotMessage = hot.message;
		const hotContent = "content" in hotMessage && Array.isArray(hotMessage.content) ? hotMessage.content : [];
		expect(hotContent.length).toBeGreaterThan(0);
		const toolCall = hotContent.find((block): block is ToolCall => block.type === "toolCall");
		expect(toolCall).toBeDefined();
		expect(toolCall?.id).toBe("tool-assistant-0-");
		expect(toolCall?.name).toBe("apply_patch");
	});

	it("cold-spills self-contained large tool arguments and rehydrates them for fidelity APIs", () => {
		const { session, oldAssistantEntryId, firstKeptEntryId, compactionEntryId, argumentPayload } =
			buildSelfContainedColdToolArgumentSession();

		const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		expect(result.residentTextReadCount).toBe(0);
		expect(result.residentImageReadCount).toBe(0);
		const canonicalAfter = session.getCanonicalEntryForTests(oldAssistantEntryId) as SessionMessageEntry;
		const sentinel = coldSpillArgumentsSentinel(toolCallArguments(canonicalAfter));
		expect(sentinel.refPath).toBe("message.content.0.arguments");
		expect(sentinel.notice).toBe("[Compacted history content evicted to durable cold storage]");

		expectToolArgumentArrayPayload(
			session.getEntryForFidelity(oldAssistantEntryId) as SessionMessageEntry,
			argumentPayload,
		);
		const branchEntry = session
			.getBranchForFidelity(oldAssistantEntryId)
			.find((entry): entry is SessionMessageEntry => entry.id === oldAssistantEntryId && entry.type === "message");
		expect(branchEntry).toBeDefined();
		expectToolArgumentArrayPayload(branchEntry as SessionMessageEntry, argumentPayload);
		const exportEntry = session
			.getEntriesForExport()
			.find((entry): entry is SessionMessageEntry => entry.id === oldAssistantEntryId && entry.type === "message");
		expect(exportEntry).toBeDefined();
		expectToolArgumentArrayPayload(exportEntry as SessionMessageEntry, argumentPayload);
		const hot = session.getCanonicalEntryForTests(oldAssistantEntryId) as SessionMessageEntry;
		const aggregatePayloadRef = hot.evictedContent?.payloads["message.content.0.arguments"];
		expect(aggregatePayloadRef).toBeDefined();
		expectNoResidentSentinel(session.getEntryForFidelity(oldAssistantEntryId));
	});

	it("preserves custom message shell fields after eviction", () => {
		const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
		session.appendMessage(userMessage("old-user"));
		const customId = session.appendCustomMessageEntry(
			"custom.test",
			[
				{
					type: "toolCall",
					id: "custom-tool",
					name: "custom_tool",
					customWireName: "wire_custom_tool",
					arguments: { payload: Array.from({ length: 80 }, (_, index) => ({ index, text: `arg-${index}` })) },
				},
			] as unknown as CustomMessageEntry["content"],
			true,
			{ visible: true },
			"user",
		);
		const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);

		const hot = session.getCanonicalEntryForTests(customId) as CustomMessageEntry;
		expect(hot.type).toBe("custom_message");
		expect(hot.customType).toBe("custom.test");
		expect(hot.display).toBe(true);
		expect(hot.id).toBe(customId);
		expect(hot.parentId).not.toBeNull();
		expect(hot.evictedContent?.reason).toBe("compacted_history");
	});

	it("keeps legacy inferred default model when the only model-bearing assistant was evicted", () => {
		const { session, firstKeptEntryId } = buildLargeSession(4, false);
		const before = session.buildSessionContext().models.default;
		expect(before).toBe("anthropic/test-model");
		const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);

		expect(session.buildSessionContext().models.default).toBe(before);
	});

	it("promotes resident text sentinels to durable cold storage for fidelity rehydration", () => {
		const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
		const oldNeedle = `resident-user-text-${"u".repeat(520_000)}-end`;
		const oldEntryId = session.appendMessage({
			role: "user",
			content: [{ type: "text", text: oldNeedle }],
			timestamp: Date.now(),
		});
		const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
		const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		expect(result.residentTextReadCount).toBe(1);

		const hot = session.getCanonicalEntryForTests(oldEntryId) as SessionMessageEntry;
		const hotMessage = hot.message;
		const hotContent = "content" in hotMessage && Array.isArray(hotMessage.content) ? hotMessage.content : [];
		const textBlock = hotContent.find((block): block is TextContent => block.type === "text");
		expect(textBlock?.text).toBe("[Compacted history content evicted to durable cold storage]");
		expect(hot.evictedContent?.payloads["message.content.0.text"]).toBeDefined();

		const fidelity = session.getEntryForFidelity(oldEntryId) as SessionMessageEntry;
		expect(messageContentText(fidelity)).toContain(oldNeedle);
	});
	it("does not materialize promoted resident text as a heap string (originalChars is byte length)", () => {
		const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
		// Multi-byte text: UTF-8 byte length (51000) > JS string length (17000) and >= TEXT_EXTERNALIZE_THRESHOLD (16384).
		const text = "각".repeat(17_000);
		const expectedBytes = Buffer.byteLength(text, "utf8");
		expect(expectedBytes).toBeGreaterThan(text.length);
		const oldEntryId = session.appendMessage({
			role: "user",
			content: [{ type: "text", text }],
			timestamp: Date.now(),
		});
		const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
		const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		expect(result.residentTextReadCount).toBe(1);

		const hot = session.getCanonicalEntryForTests(oldEntryId) as SessionMessageEntry;
		const ref = hot.evictedContent?.payloads["message.content.0.text"];
		expect(ref).toBeDefined();
		// originalChars must be the UTF-8 BYTE length, proving eviction did not call
		// data.toString("utf8") (which would yield the smaller JS string length).
		expect(ref?.originalChars).toBe(expectedBytes);
		expect(ref?.originalChars).not.toBe(text.length);

		const fidelity = session.getEntryForFidelity(oldEntryId) as SessionMessageEntry;
		expect(messageContentText(fidelity)).toContain(text);
	});

	it("promotes resident sentinels in hot tool arguments and materializes them for fidelity APIs", () => {
		const { session, oldAssistantEntryId, firstKeptEntryId, compactionEntryId, largeArgument } =
			buildResidentColdToolArgumentSession();
		const canonicalBefore = session.getCanonicalEntryForTests(oldAssistantEntryId) as SessionMessageEntry;
		const beforeArgs = toolCallArguments(canonicalBefore) as { payload?: unknown };
		residentTextSentinel(beforeArgs.payload);

		const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		expect(result.residentTextReadCount).toBe(1);
		expect(result.residentImageReadCount).toBe(0);
		const canonicalAfter = session.getCanonicalEntryForTests(oldAssistantEntryId) as SessionMessageEntry;
		const afterArgs = toolCallArguments(canonicalAfter) as { payload?: unknown };
		expect(afterArgs.payload).toBe("[Compacted history content evicted to durable cold storage]");
		expect(canonicalAfter.evictedContent?.payloads["message.content.0.arguments.payload"]).toBeDefined();

		expectToolArgumentPayload(session.getEntryForFidelity(oldAssistantEntryId) as SessionMessageEntry, largeArgument);
		const branchEntry = session
			.getBranchForFidelity(oldAssistantEntryId)
			.find((entry): entry is SessionMessageEntry => entry.id === oldAssistantEntryId && entry.type === "message");
		expect(branchEntry).toBeDefined();
		expectToolArgumentPayload(branchEntry as SessionMessageEntry, largeArgument);
		const exportEntry = session
			.getEntriesForExport()
			.find((entry): entry is SessionMessageEntry => entry.id === oldAssistantEntryId && entry.type === "message");
		expect(exportEntry).toBeDefined();
		expectToolArgumentPayload(exportEntry as SessionMessageEntry, largeArgument);
		expectNoResidentSentinel(session.getEntryForFidelity(oldAssistantEntryId));
	});

	it("cold-spills mixed resident and self-contained aggregate tool arguments with bounded resident promotion", () => {
		const {
			session,
			oldAssistantEntryId,
			firstKeptEntryId,
			compactionEntryId,
			residentPayload,
			aggregatePayload,
			before,
		} = buildMixedResidentAggregateToolArgumentSession(false);
		const canonicalBefore = session.getCanonicalEntryForTests(oldAssistantEntryId) as SessionMessageEntry;
		const beforeArgs = toolCallArguments(canonicalBefore) as {
			resident?: { nested?: unknown };
			aggregate?: unknown;
		};
		const beforeResident = beforeArgs.resident?.nested;
		residentTextSentinel(beforeResident);

		const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		expect(result.residentTextReadCount).toBe(1);
		expect(result.residentImageReadCount).toBe(0);
		expect(session.hotRetainedMessageCharsForTests()).toBeLessThan(ONE_MIB_CHARS);
		expect(session.hotRetainedMessageCharsForTests()).toBeLessThan(before * 0.05);

		const canonicalAfter = session.getCanonicalEntryForTests(oldAssistantEntryId) as SessionMessageEntry;
		const afterArgs = toolCallArguments(canonicalAfter) as {
			resident?: { nested?: unknown };
			aggregate?: unknown;
		};
		expect(afterArgs.resident?.nested).toBe("[Compacted history content evicted to durable cold storage]");
		const residentRef = canonicalAfter.evictedContent?.payloads["message.content.0.arguments.resident.nested"];
		expect(residentRef).toBeDefined();
		const aggregateSentinel = coldSpillArgumentsSentinel(afterArgs.aggregate);
		expect(aggregateSentinel.refPath).toBe("message.content.0.arguments.aggregate");
		const aggregateRef = canonicalAfter.evictedContent?.payloads["message.content.0.arguments.aggregate"];
		expect(aggregateRef).toBeDefined();

		const fidelity = session.getEntryForFidelity(oldAssistantEntryId) as SessionMessageEntry;
		const fidelityArgs = toolCallArguments(fidelity) as {
			resident?: { nested?: unknown };
			aggregate?: unknown;
		};
		expect(fidelityArgs.resident?.nested).toBe(residentPayload);
		expect(fidelityArgs.aggregate).toEqual(aggregatePayload);
		expectNoResidentSentinel(fidelity);
	});

	it("rehydrates resident sentinels inside cold-spilled tool arguments for uncovered side branches", () => {
		const { session, oldAssistantEntryId, firstKeptEntryId, compactionEntryId, largeArgument } =
			buildResidentColdToolArgumentSession();
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		session.branch(oldAssistantEntryId);

		const context = session.buildSessionContext();
		const serialized = JSON.stringify(context.messages);
		expect(serialized).toContain(largeArgument);
		expect(serialized).not.toContain("__gjcResidentBlob");
	});

	it("rehydrates self-contained cold spills and resident-preserved arguments after persisted close and reopen", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-cold-spill-reopen-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));
			const selfContainedPayload = Array.from({ length: 180 }, (_, index) => ({
				index,
				text: `persisted-self-contained-${index}`,
			}));
			const residentPayload = `persisted-resident-argument-${"r".repeat(17_000)}`;
			const selfContainedEntryId = session.appendMessage({
				...assistantMessage("persisted-self-contained"),
				content: [
					{
						type: "toolCall",
						id: "persisted-self-contained",
						name: "persisted_self_contained",
						arguments: { payload: selfContainedPayload },
					},
				],
			});
			const residentEntryId = session.appendMessage({
				...assistantMessage("persisted-resident"),
				content: [
					{
						type: "toolCall",
						id: "persisted-resident",
						name: "persisted_resident",
						arguments: { payload: residentPayload },
					},
				],
			});
			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			expect(result.residentTextReadCount).toBe(1);
			expect(result.residentImageReadCount).toBe(0);
			const selfContainedHot = session.getCanonicalEntryForTests(selfContainedEntryId) as SessionMessageEntry;
			coldSpillArgumentsSentinel(toolCallArguments(selfContainedHot));
			const residentHot = session.getCanonicalEntryForTests(residentEntryId) as SessionMessageEntry;
			const residentHotArgs = toolCallArguments(residentHot) as { payload?: unknown };
			expect(residentHotArgs.payload).toBe("[Compacted history content evicted to durable cold storage]");
			expect(residentHot.evictedContent?.payloads["message.content.0.arguments.payload"]).toBeDefined();
			await session.ensureOnDisk();
			await session.rewriteEntries();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();

			reopened = await SessionManager.open(sessionFile);
			expectToolArgumentArrayPayload(
				reopened.getEntryForFidelity(selfContainedEntryId) as SessionMessageEntry,
				selfContainedPayload,
			);
			expectToolArgumentPayload(
				reopened.getEntryForFidelity(residentEntryId) as SessionMessageEntry,
				residentPayload,
			);
			const branch = reopened.getBranchForFidelity(residentEntryId);
			const branchSelfContained = branch.find(
				(entry): entry is SessionMessageEntry => entry.id === selfContainedEntryId && entry.type === "message",
			);
			const branchResident = branch.find(
				(entry): entry is SessionMessageEntry => entry.id === residentEntryId && entry.type === "message",
			);
			expect(branchSelfContained).toBeDefined();
			expect(branchResident).toBeDefined();
			expectToolArgumentArrayPayload(branchSelfContained as SessionMessageEntry, selfContainedPayload);
			expectToolArgumentPayload(branchResident as SessionMessageEntry, residentPayload);
			const exported = reopened.getEntriesForExport();
			const exportSelfContained = exported.find(
				(entry): entry is SessionMessageEntry => entry.id === selfContainedEntryId && entry.type === "message",
			);
			const exportResident = exported.find(
				(entry): entry is SessionMessageEntry => entry.id === residentEntryId && entry.type === "message",
			);
			expect(exportSelfContained).toBeDefined();
			expect(exportResident).toBeDefined();
			expectToolArgumentArrayPayload(exportSelfContained as SessionMessageEntry, selfContainedPayload);
			expectToolArgumentPayload(exportResident as SessionMessageEntry, residentPayload);
			expectNoResidentSentinel(reopened.getEntryForFidelity(selfContainedEntryId));
			expectNoResidentSentinel(reopened.getEntryForFidelity(residentEntryId));

			reopened.branch(residentEntryId);
			const context = reopened.buildSessionContext();
			const serialized = JSON.stringify(context.messages);
			expect(serialized).toContain("persisted-self-contained-179");
			expect(serialized).toContain(residentPayload);
			expect(serialized).not.toContain("cold-spill blob unavailable");
			expect(serialized).not.toContain("__gjcResidentBlob");
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("rehydrates mixed resident and self-contained aggregate tool arguments after persisted close and reopen", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-cold-spill-mixed-reopen-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));
			const residentPayload = `mixed-persisted-resident-argument-${"r".repeat(17_000)}`;
			const aggregatePayload = Array.from({ length: 20_000 }, (_, index) => ({
				index,
				text: `mixed-persisted-small-${index}-${"a".repeat(80)}`,
			}));
			const oldAssistantEntryId = session.appendMessage({
				...assistantMessage("mixed-persisted-resident-aggregate"),
				content: [
					{
						type: "toolCall",
						id: "mixed-persisted-resident-aggregate",
						name: "mixed_persisted_resident_aggregate",
						arguments: { resident: { nested: residentPayload }, aggregate: aggregatePayload },
					},
				],
			});
			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			const before = session.hotRetainedMessageCharsForTests();

			const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			expect(result.residentTextReadCount).toBe(1);
			expect(result.residentImageReadCount).toBe(0);
			expect(session.hotRetainedMessageCharsForTests()).toBeLessThan(ONE_MIB_CHARS);
			expect(session.hotRetainedMessageCharsForTests()).toBeLessThan(before * 0.05);
			const canonicalAfter = session.getCanonicalEntryForTests(oldAssistantEntryId) as SessionMessageEntry;
			const aggregateRef = canonicalAfter.evictedContent?.payloads["message.content.0.arguments.aggregate"];
			expect(aggregateRef).toBeDefined();
			expectColdBlobSentinelFree(aggregateRef as ColdSpillRef, aggregatePayload);
			const residentRef = canonicalAfter.evictedContent?.payloads["message.content.0.arguments.resident.nested"];
			expect(residentRef).toBeDefined();

			await session.ensureOnDisk();
			await session.rewriteEntries();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();

			reopened = await SessionManager.open(sessionFile);
			const fidelity = reopened.getEntryForFidelity(oldAssistantEntryId) as SessionMessageEntry;
			const fidelityArgs = toolCallArguments(fidelity) as {
				resident?: { nested?: unknown };
				aggregate?: unknown;
			};
			expect(fidelityArgs.resident?.nested).toBe(residentPayload);
			expect(fidelityArgs.aggregate).toEqual(aggregatePayload);
			expectNoResidentSentinel(fidelity);
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("creates branched sessions from cold-spill refs without truncating rehydrated content", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-cold-spill-branch-"));
		let branch: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));
			const marker = `branch-cold-marker-${"b".repeat(520_000)}-end`;
			const oldUserId = session.appendMessage({
				role: "user",
				content: [{ type: "text", text: marker }],
				timestamp: Date.now(),
			});
			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			await session.ensureOnDisk();
			await session.flush();

			const branchFile = session.createBranchedSession(oldUserId);
			expect(branchFile).toBeString();
			await session.close();

			branch = await SessionManager.open(branchFile!);
			const fidelity = branch.getEntryForFidelity(oldUserId) as SessionMessageEntry;
			expect(messageContentText(fidelity)).toContain(marker);
			expect(messageContentText(fidelity).length).toBeGreaterThan(500_000);
			expect(messageContentText(fidelity)).not.toContain("truncated");
		} finally {
			await branch?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("rehydrates cold-spill refs after a session file rename or move", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-cold-spill-rename-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));
			const marker = `rename-cold-marker-${"r".repeat(520_000)}-end`;
			const oldUserId = session.appendMessage({
				role: "user",
				content: [{ type: "text", text: marker }],
				timestamp: Date.now(),
			});
			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			await session.ensureOnDisk();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();

			const movedFile = path.join(root, "moved-session.jsonl");
			fs.renameSync(sessionFile, movedFile);

			reopened = await SessionManager.open(movedFile);
			const fidelity = reopened.getEntryForFidelity(oldUserId) as SessionMessageEntry;
			expect(messageContentText(fidelity)).toContain(marker);
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("keeps branch cold-spill refs rehydratable after deleting the source session", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-cold-spill-source-delete-"));
		let branch: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));
			const marker = `source-delete-cold-marker-${"s".repeat(520_000)}-end`;
			const oldUserId = session.appendMessage({
				role: "user",
				content: [{ type: "text", text: marker }],
				timestamp: Date.now(),
			});
			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			await session.ensureOnDisk();
			await session.flush();
			const sourceFile = session.getSessionFile();
			if (!sourceFile) throw new Error("Expected persisted session file");
			const branchFile = session.createBranchedSession(oldUserId);
			expect(branchFile).toBeString();
			await session.close();

			fs.rmSync(sourceFile, { force: true });

			branch = await SessionManager.open(branchFile!);
			const fidelity = branch.getEntryForFidelity(oldUserId) as SessionMessageEntry;
			expect(messageContentText(fidelity)).toContain(marker);
		} finally {
			await branch?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});
	it("keeps hot chars bounded for a 10MB fixture", () => {
		const { session, firstKeptEntryId, before } = buildLargeSession(50, false);
		const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		const after = session.hotRetainedMessageCharsForTests();
		expect(before).toBeGreaterThanOrEqual(10_000_000);
		expect(after).toBeLessThanOrEqual(BASE + 50 * REF_BOUND);
		expect(after).toBeLessThan(ONE_MIB_CHARS);
		expect(after).toBeLessThan(before * 0.05);
	});
	it("spills tool-result details and thinking signatures out of compacted history and rehydrates them after reopen", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-cold-spill-details-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));
			const signature = `sig-${"s".repeat(8_000)}`;
			const screenshot = "A".repeat(200_000);
			const rawContent = [
				{ type: "text", text: "snapshot ok" },
				{ type: "image", data: screenshot, mimeType: "image/png" },
			];
			const assistantId = session.appendMessage({
				...assistantMessage("details"),
				content: [
					{ type: "thinking", thinking: "", thinkingSignature: signature },
					{ type: "toolCall", id: "mcp-call", name: "mcp__aside_repl", arguments: { code: "1" } },
				],
			});
			const resultId = session.appendMessage({
				role: "toolResult",
				toolCallId: "mcp-call",
				toolName: "mcp__aside_repl",
				content: [{ type: "text", text: "snapshot ok" }],
				details: { serverName: "aside", mcpToolName: "repl", rawContent },
				isError: false,
				timestamp: Date.now(),
			});
			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			expect(result.evictedEntries).toBe(2);

			const hotResult = session.getCanonicalEntryForTests(resultId) as SessionMessageEntry;
			expect(JSON.stringify(hotResult)).not.toContain(screenshot);
			expect(
				Object.keys(hotResult.evictedContent?.payloads ?? {}).some(key => key.startsWith("message.details")),
			).toBe(true);
			const hotAssistant = session.getCanonicalEntryForTests(assistantId) as SessionMessageEntry;
			expect(JSON.stringify(hotAssistant)).not.toContain(signature);

			await session.ensureOnDisk();
			await session.rewriteEntries();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();
			const persisted = fs.readFileSync(sessionFile, "utf8");
			expect(persisted).not.toContain(screenshot);
			expect(persisted).not.toContain(signature);

			reopened = await SessionManager.open(sessionFile);
			const restoredResult = reopened.getEntryForFidelity(resultId) as SessionMessageEntry;
			expect((restoredResult.message as { details?: unknown }).details).toEqual({
				serverName: "aside",
				mcpToolName: "repl",
				rawContent,
			});
			const restoredAssistant = reopened.getEntryForFidelity(assistantId) as SessionMessageEntry;
			const thinking = (restoredAssistant.message as AssistantMessage).content[0];
			expect(thinking).toEqual({ type: "thinking", thinking: "", thinkingSignature: signature });
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});
	it("degrades an unrecoverable cold-spilled tool argument to malformed instead of emitting a non-object", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-cold-spill-missing-blob-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));
			const payload = Array.from({ length: 180 }, (_, index) => ({
				index,
				text: `missing-blob-payload-${index}`,
			}));
			const toolEntryId = session.appendMessage({
				...assistantMessage("missing-blob"),
				content: [{ type: "toolCall", id: "missing-blob", name: "missing_blob", arguments: { payload } }],
			});
			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			session.evictCompactedContent(firstKeptEntryId, compactionEntryId);

			const evicted = session.getCanonicalEntryForTests(toolEntryId) as SessionMessageEntry;
			const ref = evicted.evictedContent?.payloads["message.content.0.arguments"] as ColdSpillRef;
			expect(ref).toBeDefined();

			await session.ensureOnDisk();
			await session.rewriteEntries();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();

			// Make the payload unrecoverable the way a pruned cache, partial restore
			// or bit-rot does: the marker stays well-formed but no longer resolves.
			// Repointing the marker's hash inside this session's own file keeps the
			// process-wide blob directory (`getBlobsDir()`) untouched, so this test
			// cannot delete a blob that a sibling test — or a real user — still owns.
			const rewritten = fs.readFileSync(sessionFile, "utf8").replaceAll(ref.sha256, "0".repeat(64));
			fs.writeFileSync(sessionFile, rewritten);

			reopened = await SessionManager.open(sessionFile);
			reopened.branch(toolEntryId);
			const [toolCall] = reopened
				.buildSessionContext()
				.messages.flatMap(message =>
					"content" in message && Array.isArray(message.content)
						? message.content.filter((block): block is ToolCall => block.type === "toolCall")
						: [],
				);

			// The provider contract: `arguments` must be an object, or Anthropic
			// rejects the entire request with
			// `tool_use.input: Input should be a valid dictionary`.
			expect(toolCall).toBeDefined();
			expect(toolCall.arguments).toBeObject();
			// And the call must be flagged so the agent loop refuses to execute it
			// rather than running a tool on recovered prose.
			expect(toolCall.incompleteArguments).toBe(true);
			expect(toolCall.incompleteArgumentsReason).toBe("malformed");
			expect(JSON.stringify(toolCall.arguments)).toContain("Cold-spill blob unavailable");
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("[P2-1] preserves task tool usage when cold-spilling details", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-task-usage-preserve-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));
			// Create a task tool result with large details and usage
			const largeDetails = {
				// Large payload to trigger cold-spilling
				rawContent: Array.from({ length: 500 }, (_, i) => ({
					index: i,
					data: "x".repeat(2000),
				})),
				// Usage field that must be preserved
				usage: {
					input: 100,
					output: 50,
					cacheRead: 10,
					cacheWrite: 5,
				},
			};
			const resultId = session.appendMessage({
				role: "toolResult",
				toolCallId: "task-call",
				toolName: "task",
				content: [{ type: "text", text: "task result" }],
				details: largeDetails,
				isError: false,
				timestamp: Date.now(),
			});

			// Record usage after appending the message
			const usageAfterAppend = session.getUsageStatistics();

			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			session.evictCompactedContent(firstKeptEntryId, compactionEntryId);

			// Verify usage is preserved in the canonical entry even after cold-spill
			const hotResult = session.getCanonicalEntryForTests(resultId) as SessionMessageEntry;
			const hotDetails = (hotResult.message as { details?: unknown }).details as Record<string, unknown> | undefined;
			expect(hotDetails?.usage).toEqual(largeDetails.usage);

			// Verify usage is still in statistics after cold-spill
			const usageAfterEvict = session.getUsageStatistics();
			expect(usageAfterEvict).toEqual(usageAfterAppend);

			await session.ensureOnDisk();
			await session.rewriteEntries();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();

			// Reopen and verify usage is recovered from details
			reopened = await SessionManager.open(sessionFile);
			const usageAfterReopen = reopened.getUsageStatistics();
			expect(usageAfterReopen.input).toBe(usageAfterAppend.input);
			expect(usageAfterReopen.output).toBe(usageAfterAppend.output);

			// Verify the details still contain usage when accessed
			const restoredResult = reopened.getEntryForFidelity(resultId) as SessionMessageEntry;
			const restoredDetails = (restoredResult.message as { details?: unknown }).details as
				| Record<string, unknown>
				| undefined;
			expect(restoredDetails?.usage).toEqual(largeDetails.usage);
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("[P2-2] handles malicious resident-blob sentinels in untrusted tool details gracefully", () => {
		const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
		// Create a tool result where the MCP server returned a forged resident-blob sentinel
		const forgedSentinel = {
			__gjcResidentBlob: true,
			kind: "text" as const,
			ref: `blob:sha256:${"f".repeat(64)}`, // Invalid hash that won't resolve
		};
		const maliciousDetails = {
			rawContent: forgedSentinel, // Untrusted content with forged sentinel
			safe: "value",
			// Add large payload to trigger cold-spilling
			largeData: Array.from({ length: 500 }, (_, i) => ({
				index: i,
				data: `malicious-payload-${{ i }}`.repeat(10),
			})),
		};
		const resultId = session.appendMessage({
			role: "toolResult",
			toolCallId: "mcp-call",
			toolName: "mcp_server",
			content: [{ type: "text", text: "result" }],
			details: maliciousDetails,
			isError: false,
			timestamp: Date.now(),
		});

		const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);

		// This should NOT throw even though the sentinel is malicious and refers to missing storage
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);

		// Verify compaction succeeded despite malicious sentinel
		const hotResult = session.getCanonicalEntryForTests(resultId) as SessionMessageEntry;
		const hotDetails = (hotResult.message as { details?: unknown }).details as Record<string, unknown> | undefined;

		// The malicious sentinel should be preserved as-is (not treated as internal)
		expect((hotDetails?.rawContent as Record<string, unknown> | undefined)?.__gjcResidentBlob).toBe(true);
		expect((hotDetails?.rawContent as Record<string, unknown> | undefined)?.ref).toBe(
			`blob:sha256:${"f".repeat(64)}`,
		);
	});

	it("[P3] handles dotted-key collisions in cold-spill paths", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-dotted-key-collision-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));
			// `field` holds a sentinel-shaped value, so cold-spill descends into it and spills `field.a`
			// on its own. Its path must not collide with the sibling top-level key "field.a".
			const detailsWithCollision = {
				"field.a": Array.from({ length: 1000 }, (_, i) => ({ index: i, data: `collision-${i}` })),
				field: {
					a: Array.from({ length: 1000 }, (_, i) => ({ index: i, data: `nested-${i}` })),
					raw: { __gjcResidentBlob: true, kind: "text" as const, ref: `blob:sha256:${"e".repeat(64)}` },
				},
			};
			const resultId = session.appendMessage({
				role: "toolResult",
				toolCallId: "collision-call",
				toolName: "collision_detector",
				content: [{ type: "text", text: "ok" }],
				details: detailsWithCollision,
				isError: false,
				timestamp: Date.now(),
			});

			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			session.evictCompactedContent(firstKeptEntryId, compactionEntryId);

			// Verify the details were cold-spilled
			const hotEntry = session.getCanonicalEntryForTests(resultId) as SessionMessageEntry;
			const hotDetails = (hotEntry.message as { details?: unknown }).details;
			expect(hotDetails).toBeDefined(); // Details should exist (either whole or partial)

			await session.ensureOnDisk();
			await session.rewriteEntries();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();

			// Reopen and verify both dotted and nested keys are recovered correctly
			reopened = await SessionManager.open(sessionFile);
			const restoredEntry = reopened.getEntryForFidelity(resultId) as SessionMessageEntry;
			const restoredDetails = (restoredEntry.message as { details?: unknown }).details as
				| Record<string, unknown>
				| undefined;
			expect(restoredDetails?.["field.a"]).toEqual(detailsWithCollision["field.a"]);
			expect((restoredDetails?.field as Record<string, unknown>)?.a).toEqual(detailsWithCollision.field.a);
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("[P2-1] preserves legacy cold-spill paths with v0 encoding (raw dot-join lookups)", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-legacy-paths-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));

			// String payloads are restored through the marker's path keys (not a refPath sentinel), so a
			// dotted key only resolves if the reader walks with the encoding the marker was written in.
			const legacyDetails = {
				"a.b": `legacy-dotted-${"x".repeat(2048)}`,
				regular: { nested: `legacy-nested-${"y".repeat(2048)}` },
				// A sentinel-shaped value makes cold-spill descend per key instead of spilling details whole.
				raw: { __gjcResidentBlob: true, kind: "text" as const, ref: `blob:sha256:${"d".repeat(64)}` },
			};
			const toolId = session.appendMessage({
				role: "toolResult",
				toolCallId: "legacy-call",
				toolName: "legacy_tool",
				content: [{ type: "text", text: "legacy ok" }],
				details: legacyDetails,
				isError: false,
				timestamp: Date.now(),
			});
			const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			const marker = (session.getCanonicalEntryForTests(toolId) as SessionMessageEntry).evictedContent;
			expect(marker?.pathEncoding).toBe("v1");
			expect(Object.keys(marker?.payloads ?? {})).toContain("message.details.a\\.b");

			await session.ensureOnDisk();
			await session.rewriteEntries();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();

			// Rewrite the persisted marker the way v0.19.2 wrote it: no pathEncoding, raw dot-joined keys.
			const persisted = fs.readFileSync(sessionFile, "utf8");
			const legacy = persisted
				.replaceAll(',"pathEncoding":"v1"', "")
				.replaceAll('"message.details.a\\\\.b"', '"message.details.a.b"');
			expect(legacy).not.toBe(persisted);
			expect(legacy).not.toContain("pathEncoding");
			expect(legacy).toContain('"message.details.a.b"');
			fs.writeFileSync(sessionFile, legacy);

			reopened = await SessionManager.open(sessionFile);
			const restored = reopened.getEntryForFidelity(toolId) as SessionMessageEntry;
			const restoredDetails = (restored.message as { details?: unknown }).details as Record<string, unknown>;
			expect(restoredDetails["a.b"]).toBe(legacyDetails["a.b"]);
			expect((restoredDetails.regular as Record<string, unknown>).nested).toBe(legacyDetails.regular.nested);
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("[P2-2] safely handles cold-spill refs with dangerous refPath values (constructor, __proto__)", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-dangerous-refs-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));

			// Create large content that will trigger eviction
			const largeContent = Array.from({ length: 500 }, (_, i) => ({
				index: i,
				data: `large-${i}-${"".padStart(100, "x")}`,
			}));

			// Create a message with MCP tool with large payload
			session.appendMessage({
				...assistantMessage("mcp"),
				content: [
					{
						type: "toolCall",
						id: "mcp-call",
						name: "mcp__aside_repl",
						arguments: { code: "1", largeData: largeContent },
					},
				],
			});

			const resultId = session.appendMessage({
				role: "toolResult",
				toolCallId: "mcp-call",
				toolName: "mcp__aside_repl",
				content: [{ type: "text", text: "result" }],
				// Simulate untrusted details with a marker-shaped object but dangerous refPath
				details: {
					__gjcColdSpillArguments: true,
					refPath: "constructor", // Dangerous - could access Object.constructor
					payloads: {},
					largeMcpResponse: largeContent, // Add large data to trigger eviction
				},
				isError: false,
				timestamp: Date.now(),
			});

			const firstKeptEntryId = session.appendMessage({
				role: "user",
				content: "kept",
				timestamp: Date.now(),
			});
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);

			// This should not throw even with dangerous refPath values
			const result = session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
			expect(result.evictedEntries).toBeGreaterThan(0);

			await session.ensureOnDisk();
			await session.rewriteEntries();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();

			// Reopen and verify no exceptions are thrown during rehydration
			reopened = await SessionManager.open(sessionFile);
			const restoredResult = reopened.getEntryForFidelity(resultId) as SessionMessageEntry;

			// The dangerous marker-shaped object should remain unchanged (not dereferenced)
			const restoredDetails = (restoredResult.message as { details?: unknown }).details;
			expect(restoredDetails).toBeDefined();
			// Should not have thrown and should return the sentinel unchanged
			expect(restoredDetails).toHaveProperty("__gjcColdSpillArguments", true);
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});

	it("[P3] applies details.usage exception only to task tool results", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-usage-exception-"));
		let reopened: SessionManager | undefined;
		try {
			const session = SessionManager.create(root, SessionManager.getDefaultSessionDir(root, root));

			const largePayload = Array.from({ length: 500 }, (_, i) => ({
				index: i,
				data: `large-${i}-${"".padStart(100, "x")}`,
			}));

			// Non-task tool: usage follows normal cold-spill rules
			session.appendMessage({
				role: "toolResult",
				toolCallId: "mcp-call",
				toolName: "mcp__aside_repl",
				content: [{ type: "text", text: "result" }],
				details: {
					serverName: "aside",
					rawContent: largePayload,
				},
				isError: false,
				timestamp: Date.now(),
			});

			// Task tool: usage is explicitly preserved inline
			const taskToolId = session.appendMessage({
				role: "toolResult",
				toolCallId: "task-call",
				toolName: "task",
				content: [{ type: "text", text: "task result" }],
				details: {
					raw: largePayload,
					usage: { input: 5000, output: 10000 },
				},
				isError: false,
				timestamp: Date.now(),
			});

			const firstKeptEntryId = session.appendMessage({
				role: "user",
				content: "kept",
				timestamp: Date.now(),
			});
			const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
			session.evictCompactedContent(firstKeptEntryId, compactionEntryId);

			// Task tool: usage must be preserved inline in the message
			const taskEntry = session.getCanonicalEntryForTests(taskToolId) as SessionMessageEntry;
			const taskDetails = (taskEntry.message as { details?: unknown }).details as
				| Record<string, unknown>
				| undefined;
			expect(taskDetails?.usage).toEqual({ input: 5000, output: 10000 }); // Usage preserved inline

			await session.ensureOnDisk();
			await session.rewriteEntries();
			await session.flush();
			const sessionFile = session.getSessionFile();
			if (!sessionFile) throw new Error("Expected persisted session file");
			await session.close();

			// Reopen and verify usage preservation behavior persists
			reopened = await SessionManager.open(sessionFile);

			const restoredTaskEntry = reopened.getEntryForFidelity(taskToolId) as SessionMessageEntry;
			const restoredTaskDetails = (restoredTaskEntry.message as { details?: unknown }).details as
				| Record<string, unknown>
				| undefined;
			expect(restoredTaskDetails?.usage).toEqual({ input: 5000, output: 10000 }); // Usage still preserved
		} finally {
			await reopened?.close();
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});
});
