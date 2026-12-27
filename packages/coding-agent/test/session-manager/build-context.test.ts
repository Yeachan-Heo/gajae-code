import { describe, expect, it } from "bun:test";
import {
	type BranchSummaryEntry,
	buildSessionContext,
	type CompactionEntry,
	type ModelChangeEntry,
	type SessionEntry,
	type SessionMessageEntry,
	type ThinkingLevelChangeEntry,
} from "@gajae-code/coding-agent/session/session-manager";

function msg(id: string, parentId: string | null, role: "user" | "assistant", text: string): SessionMessageEntry {
	const base = { type: "message" as const, id, parentId, timestamp: "2025-01-01T00:00:00Z" };
	if (role === "user") {
		return { ...base, message: { role, content: text, timestamp: 1 } };
	}
	return {
		...base,
		message: {
			role,
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-test",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		},
	};
}

function compaction(id: string, parentId: string | null, summary: string, firstKeptEntryId: string): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:00Z",
		summary,
		firstKeptEntryId,
		tokensBefore: 1000,
	};
}

function branchSummary(id: string, parentId: string | null, summary: string, fromId: string): BranchSummaryEntry {
	return { type: "branch_summary", id, parentId, timestamp: "2025-01-01T00:00:00Z", summary, fromId };
}

function thinkingLevel(id: string, parentId: string | null, level: string): ThinkingLevelChangeEntry {
	return { type: "thinking_level_change", id, parentId, timestamp: "2025-01-01T00:00:00Z", thinkingLevel: level };
}

function modelChange(id: string, parentId: string | null, provider: string, modelId: string): ModelChangeEntry {
	return { type: "model_change", id, parentId, timestamp: "2025-01-01T00:00:00Z", model: `${provider}/${modelId}` };
}

describe("buildSessionContext", () => {
	describe("trivial cases", () => {
		it("empty entries returns empty context", () => {
			const ctx = buildSessionContext([]);
			expect(ctx.messages).toEqual([]);
			expect(ctx.thinkingLevel).toBe("off");
			expect(ctx.models).toEqual({});
		});

		it("single user message", () => {
			const entries: SessionEntry[] = [msg("1", null, "user", "hello")];
			const ctx = buildSessionContext(entries);
			expect(ctx.messages).toHaveLength(1);
			expect(ctx.messages[0].role).toBe("user");
		});

		it("rehydrates custom_message attribution from entries", () => {
			const entries: SessionEntry[] = [
				{
					type: "custom_message",
					id: "1",
					parentId: null,
					timestamp: "2025-01-01T00:00:00Z",
					customType: "skill-prompt",
					content: "Summarize this file",
					display: true,
					attribution: "user",
				},
			];
			const ctx = buildSessionContext(entries);
			expect(ctx.messages).toHaveLength(1);
			const customMessage = ctx.messages[0];
			expect(customMessage?.role).toBe("custom");
			if (customMessage?.role !== "custom") throw new Error("Expected custom message");
			expect(customMessage.attribution).toBe("user");
		});
		it("preserves missing custom_message attribution on rehydration", () => {
			const entries: SessionEntry[] = [
				{
					type: "custom_message",
					id: "1",
					parentId: null,
					timestamp: "2025-01-01T00:00:00Z",
					customType: "skill-prompt",
					content: "Summarize this file",
					display: true,
				},
			];
			const ctx = buildSessionContext(entries);
			expect(ctx.messages).toHaveLength(1);
			const customMessage = ctx.messages[0];
			expect(customMessage?.role).toBe("custom");
			if (customMessage?.role !== "custom") throw new Error("Expected custom message");
			expect(customMessage.attribution).toBeUndefined();
		});
		it("simple conversation", () => {
			const entries: SessionEntry[] = [
				msg("1", null, "user", "hello"),
				msg("2", "1", "assistant", "hi there"),
				msg("3", "2", "user", "how are you"),
				msg("4", "3", "assistant", "great"),
			];
			const ctx = buildSessionContext(entries);
			expect(ctx.messages).toHaveLength(4);
			expect(ctx.messages.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
		});

		it("tracks thinking level changes", () => {
			const entries: SessionEntry[] = [
				msg("1", null, "user", "hello"),
				thinkingLevel("2", "1", "high"),
				msg("3", "2", "assistant", "thinking hard"),
			];
			const ctx = buildSessionContext(entries);
			expect(ctx.thinkingLevel).toBe("high");
			expect(ctx.messages).toHaveLength(2);
		});

		it("tracks model from assistant message", () => {
			const entries: SessionEntry[] = [msg("1", null, "user", "hello"), msg("2", "1", "assistant", "hi")];
			const ctx = buildSessionContext(entries);
			expect(ctx.models.default).toBe("anthropic/claude-test");
		});

		it("tracks model from model change entry", () => {
			const entries: SessionEntry[] = [
				msg("1", null, "user", "hello"),
				modelChange("2", "1", "openai", "gpt-4"),
				msg("3", "2", "assistant", "hi"),
			];
			const ctx = buildSessionContext(entries);
			// Issue #849: an explicit model_change with role="default" must NOT
			// be silently overwritten by a later assistant message tagged with a
			// different model id. Temporary fallbacks and provider-side
			// downgrades both produce such mismatched messages.
			expect(ctx.models.default).toBe("openai/gpt-4");
		});
	});

	describe("with compaction", () => {
		it("includes summary before kept messages", () => {
			const entries: SessionEntry[] = [
				msg("1", null, "user", "first"),
				msg("2", "1", "assistant", "response1"),
				msg("3", "2", "user", "second"),
				msg("4", "3", "assistant", "response2"),
				compaction("5", "4", "Summary of first two turns", "3"),
				msg("6", "5", "user", "third"),
				msg("7", "6", "assistant", "response3"),
			];
			const ctx = buildSessionContext(entries);

			// Should have: summary + kept (3,4) + after (6,7) = 5 messages
			expect(ctx.messages).toHaveLength(5);
			expect((ctx.messages[0] as any).summary).toContain("Summary of first two turns");
			expect((ctx.messages[1] as any).content).toBe("second");
			expect((ctx.messages[2] as any).content[0].text).toBe("response2");
			expect((ctx.messages[3] as any).content).toBe("third");
			expect((ctx.messages[4] as any).content[0].text).toBe("response3");
		});

		it("handles compaction keeping from first message", () => {
			const entries: SessionEntry[] = [
				msg("1", null, "user", "first"),
				msg("2", "1", "assistant", "response"),
				compaction("3", "2", "Empty summary", "1"),
				msg("4", "3", "user", "second"),
			];
			const ctx = buildSessionContext(entries);

			// Summary + all messages (1,2,4)
			expect(ctx.messages).toHaveLength(4);
			expect((ctx.messages[0] as any).summary).toContain("Empty summary");
		});

		it("uses preserved OpenAI replacement history instead of kept raw messages", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: "Preserved user" }] },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "first"),
				msg("2", "1", "assistant", "response"),
				remoteCompaction,
				msg("4", "3", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);
			expect(ctx.messages).toHaveLength(2);
			expect(ctx.messages[0]?.role).toBe("compactionSummary");
			if (ctx.messages[0]?.role !== "compactionSummary") throw new Error("Expected compaction summary message");
			expect(ctx.messages[0].providerPayload).toEqual({
				type: "openaiResponsesHistory",
				provider: "openai",
				items: [
					{ type: "message", role: "user", content: [{ type: "input_text", text: "Preserved user" }] },
					{ type: "compaction", encrypted_content: "enc_123" },
				],
			});
			expect((ctx.messages[1] as { content: string }).content).toBe("after compact");
		});

		it("keeps recent messages alongside openai-codex replacement history without retained users", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [{ type: "compaction", encrypted_content: "enc_123" }],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "first"),
				msg("2", "1", "assistant", "response"),
				remoteCompaction,
				msg("4", "3", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "user", "assistant", "user"]);
			expect((ctx.messages[1] as { content: string }).content).toBe("first");
			expect((ctx.messages[2] as { content: Array<{ text: string }> }).content[0].text).toBe("response");
			expect((ctx.messages[3] as { content: string }).content).toBe("after compact");
		});

		it("replays only kept assistant/tool tail when legacy codex replacement history holds the kept user turn", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: "first" }] },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "first"),
				msg("2", "1", "assistant", "response"),
				remoteCompaction,
				msg("4", "3", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user"]);
			expect((ctx.messages[1] as { content: Array<{ text: string }> }).content[0].text).toBe("response");
			expect((ctx.messages[2] as { content: string }).content).toBe("after compact");
		});

		it("suppresses only the kept user turn identified by codex retention provenance", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("4", "3a", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: "normalized repeat" }] },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						retainedUserEntryIds: ["1", null],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "repeat"),
				msg("2", "1", "assistant", "first response"),
				msg("3", "2", "user", "repeat"),
				msg("3a", "3", "assistant", "second response"),
				remoteCompaction,
				msg("5", "4", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual([
				"compactionSummary",
				"assistant",
				"user",
				"assistant",
				"user",
			]);
			expect((ctx.messages[1] as { content: Array<{ text: string }> }).content[0].text).toBe("first response");
			expect((ctx.messages[2] as { content: string }).content).toBe("repeat");
			expect((ctx.messages[3] as { content: Array<{ text: string }> }).content[0].text).toBe("second response");
			expect((ctx.messages[4] as { content: string }).content).toBe("after compact");
		});

		it("does not content-suppress a kept turn when a current provenance vector marks the item unknown", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: "same request" }] },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						retainedUserEntryIds: [null, null],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "same request"),
				msg("2", "1", "assistant", "response"),
				remoteCompaction,
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "user", "assistant"]);
			expect((ctx.messages[1] as { content: string }).content).toBe("same request");
		});

		it("suppresses the newest kept legacy duplicate occurrence", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("4", "3", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: "repeat" }] },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "repeat"),
				msg("2", "1", "assistant", "old response"),
				msg("3", "2", "user", "repeat"),
				remoteCompaction,
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "user", "assistant"]);
			expect((ctx.messages[2] as { content: Array<{ text: string }> }).content[0].text).toBe("old response");
		});

		it("suppresses a legacy retained agent-attributed custom message matched by content in the kept tail", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2a", "Remote summary", "2"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: "hook note" }] },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "hello"),
				msg("2", "1", "assistant", "response"),
				{
					type: "custom_message",
					id: "2a",
					parentId: "2",
					timestamp: "2025-01-01T00:00:00Z",
					customType: "hook-note",
					content: "hook note",
					display: false,
					attribution: "agent",
				},
				remoteCompaction,
				msg("4", "3", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user"]);
			expect((ctx.messages[1] as { content: Array<{ text: string }> }).content[0].text).toBe("response");
			expect((ctx.messages[2] as { content: string }).content).toBe("after compact");
		});

		it("keeps an unrelated kept custom message beside an identified retained turn", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("4", "3", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{
								type: "message",
								role: "user",
								content: [{ type: "input_text", text: "old historical request" }],
							},
							{ type: "message", role: "user", content: [{ type: "input_text", text: "keep" }] },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						retainedUserEntryIds: [null, "1", null],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "keep"),
				msg("2", "1", "assistant", "response"),
				{
					type: "custom_message",
					id: "3",
					parentId: "2",
					timestamp: "2025-01-01T00:00:00Z",
					customType: "hook-note",
					content: "hook note",
					display: false,
					attribution: "agent",
				},
				remoteCompaction,
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "custom"]);
			expect((ctx.messages[1] as { content: Array<{ text: string }> }).content[0].text).toBe("response");
			expect((ctx.messages[2] as { content: string }).content).toBe("hook note");
		});

		it("drops a legacy codex synthetic tool-result image when the kept tool result is replayed", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2", "Remote summary", "2"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{
								type: "message",
								role: "user",
								content: [
									{ type: "input_text", text: "Attached image(s) from tool result:" },
									{ type: "input_image", image_url: "data:image/png;base64,QUJD" },
								],
							},
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const toolResultEntry = {
				type: "message",
				id: "2",
				parentId: "1",
				timestamp: "2025-01-01T00:00:00Z",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "image", mimeType: "image/png", data: "QUJD" }],
					isError: false,
					timestamp: 1,
				},
			} as unknown as SessionMessageEntry;
			const entries: SessionEntry[] = [msg("1", null, "user", "look"), toolResultEntry, remoteCompaction];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "toolResult"]);
			const summary = ctx.messages[0];
			if (summary?.role !== "compactionSummary") throw new Error("Expected compaction summary");
			expect(summary.providerPayload?.type).toBe("openaiResponsesHistory");
			if (summary.providerPayload?.type !== "openaiResponsesHistory") throw new Error("Expected provider payload");
			expect(summary.providerPayload.items).toEqual([{ type: "compaction", encrypted_content: "enc_123" }]);
		});

		it("replays a kept recent user turn only once across replacement history and the kept tail", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: "keep me" }] },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						retainedUserEntryIds: ["1", null],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "keep me"),
				msg("2", "1", "assistant", "kept response"),
				remoteCompaction,
				msg("4", "3", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user"]);
			expect((ctx.messages[1] as { content: Array<{ text: string }> }).content[0].text).toBe("kept response");
			expect((ctx.messages[2] as { content: string }).content).toBe("after compact");
		});

		it("replays the full kept copy when a shortened retained turn has an entry id", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{
								type: "message",
								role: "user",
								content: [{ type: "input_text", text: "keep me [truncated to fit the budget]" }],
							},
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						retainedUserEntryIds: ["1", null],
						truncatedRetainedUserEntryIds: ["1"],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "keep me full content"),
				msg("2", "1", "assistant", "kept response"),
				remoteCompaction,
				msg("4", "3", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "user", "assistant", "user"]);
			expect((ctx.messages[1] as { content: string }).content).toBe("keep me full content");
			const summary = ctx.messages[0];
			if (summary?.role !== "compactionSummary") throw new Error("Expected compaction summary");
			if (summary.providerPayload?.type !== "openaiResponsesHistory") throw new Error("Expected provider payload");
			expect(summary.providerPayload.items).toEqual([{ type: "compaction", encrypted_content: "enc_123" }]);
		});

		it("preserves a base-format ID-bearing literal-marker turn without explicit truncation metadata", () => {
			const literalContent = [
				{
					type: "input_text",
					text: "persisted transformed content [truncated to fit the Codex retained-message budget]",
				},
			];
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2", "Remote summary", "1"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{ type: "message", role: "user", content: literalContent },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						retainedUserEntryIds: ["1", null],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "local source content"),
				msg("2", "1", "assistant", "kept response"),
				remoteCompaction,
				msg("4", "3", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user"]);
			expect(JSON.stringify(ctx.messages)).toContain("persisted transformed content");
			expect(JSON.stringify(ctx.messages)).not.toContain("local source content");
			const summary = ctx.messages[0];
			if (summary?.role !== "compactionSummary") throw new Error("Expected compaction summary");
			if (summary.providerPayload?.type !== "openaiResponsesHistory") throw new Error("Expected provider payload");
			expect(summary.providerPayload.items).toEqual([
				{ type: "message", role: "user", content: literalContent },
				{ type: "compaction", encrypted_content: "enc_123" },
			]);
		});

		it("preserves an ID-less legacy marker item when a distinct kept turn extends its marker-stripped prefix", () => {
			const image = { type: "input_image", image_url: "data:image/png;base64,QUJD" };
			const literalContent = [
				{ type: "input_text", text: "legacy request [truncated to fit the Codex retained-message budget]" },
				image,
			];
			const keptContent = [
				{ type: "text" as const, text: "legacy request continued" },
				{ type: "image" as const, mimeType: "image/png", data: "QUJD" },
			];
			const remoteCompaction: CompactionEntry = {
				...compaction("5", "4", "Remote summary", "3"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{ type: "message", role: "user", content: literalContent },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "older original request"),
				msg("2", "1", "assistant", "old response"),
				{
					type: "message",
					id: "3",
					parentId: "2",
					timestamp: "2025-01-01T00:00:00Z",
					message: { role: "user", content: keptContent, timestamp: 1 },
				},
				msg("4", "3", "assistant", "kept response"),
				remoteCompaction,
				msg("6", "5", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "user", "assistant", "user"]);
			expect((ctx.messages[1] as { content: unknown }).content).toEqual(keptContent);
			const summary = ctx.messages[0];
			if (summary?.role !== "compactionSummary") throw new Error("Expected compaction summary");
			if (summary.providerPayload?.type !== "openaiResponsesHistory") throw new Error("Expected provider payload");
			expect(summary.providerPayload.items).toEqual([
				{ type: "message", role: "user", content: literalContent },
				{ type: "compaction", encrypted_content: "enc_123" },
			]);
		});

		it("preserves a legacy ID-less retained turn whose literal text ends with the truncation marker", () => {
			const literal = "legacy request ends with [truncated to fit the Codex retained-message budget]";
			const remoteCompaction: CompactionEntry = {
				...compaction("5", "4", "Remote summary", "3"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_text", text: literal }] },
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", literal),
				msg("2", "1", "assistant", "old response"),
				msg("3", "2", "user", "kept recent request"),
				msg("4", "3", "assistant", "kept response"),
				remoteCompaction,
				msg("6", "5", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "user", "assistant", "user"]);
			expect((ctx.messages[1] as { content: string }).content).toBe("kept recent request");
			const summary = ctx.messages[0];
			if (summary?.role !== "compactionSummary") throw new Error("Expected compaction summary");
			if (summary.providerPayload?.type !== "openaiResponsesHistory") throw new Error("Expected provider payload");
			expect(summary.providerPayload.items).toEqual([
				{ type: "message", role: "user", content: [{ type: "input_text", text: literal }] },
				{ type: "compaction", encrypted_content: "enc_123" },
			]);
		});

		it("keeps a shortened retained turn in replacement history when it is not in the kept tail", () => {
			const remoteCompaction: CompactionEntry = {
				...compaction("3", "2", "Remote summary", "2"),
				preserveData: {
					openaiRemoteCompaction: {
						provider: "openai-codex",
						replacementHistory: [
							{
								type: "message",
								role: "user",
								content: [{ type: "input_text", text: "old [truncated to fit the budget]" }],
							},
							{ type: "compaction", encrypted_content: "enc_123" },
						],
						retainedUserEntryIds: ["1", null],
						truncatedRetainedUserEntryIds: ["1"],
						compactionItem: { type: "compaction", encrypted_content: "enc_123" },
					},
				},
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "old full content"),
				msg("2", "1", "assistant", "kept response"),
				remoteCompaction,
				msg("4", "3", "user", "after compact"),
			];
			const ctx = buildSessionContext(entries);

			expect(ctx.messages.map(message => message.role)).toEqual(["compactionSummary", "assistant", "user"]);
			const summary = ctx.messages[0];
			if (summary?.role !== "compactionSummary") throw new Error("Expected compaction summary");
			if (summary.providerPayload?.type !== "openaiResponsesHistory") throw new Error("Expected provider payload");
			expect(summary.providerPayload.items).toEqual([
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "old [truncated to fit the budget]" }],
				},
				{ type: "compaction", encrypted_content: "enc_123" },
			]);
		});

		it("multiple compactions uses latest", () => {
			const entries: SessionEntry[] = [
				msg("1", null, "user", "a"),
				msg("2", "1", "assistant", "b"),
				compaction("3", "2", "First summary", "1"),
				msg("4", "3", "user", "c"),
				msg("5", "4", "assistant", "d"),
				compaction("6", "5", "Second summary", "4"),
				msg("7", "6", "user", "e"),
			];
			const ctx = buildSessionContext(entries);

			// Should use second summary, keep from 4
			expect(ctx.messages).toHaveLength(4);
			expect((ctx.messages[0] as any).summary).toContain("Second summary");
		});
	});

	describe("with branches", () => {
		it("follows path to specified leaf", () => {
			// Tree:
			//   1 -> 2 -> 3 (branch A)
			//         \-> 4 (branch B)
			const entries: SessionEntry[] = [
				msg("1", null, "user", "start"),
				msg("2", "1", "assistant", "response"),
				msg("3", "2", "user", "branch A"),
				msg("4", "2", "user", "branch B"),
			];

			const ctxA = buildSessionContext(entries, "3");
			expect(ctxA.messages).toHaveLength(3);
			expect((ctxA.messages[2] as any).content).toBe("branch A");

			const ctxB = buildSessionContext(entries, "4");
			expect(ctxB.messages).toHaveLength(3);
			expect((ctxB.messages[2] as any).content).toBe("branch B");
		});

		it("includes branch summary in path", () => {
			const entries: SessionEntry[] = [
				msg("1", null, "user", "start"),
				msg("2", "1", "assistant", "response"),
				msg("3", "2", "user", "abandoned path"),
				branchSummary("4", "2", "Summary of abandoned work", "3"),
				msg("5", "4", "user", "new direction"),
			];
			const ctx = buildSessionContext(entries, "5");

			expect(ctx.messages).toHaveLength(4);
			expect((ctx.messages[2] as any).summary).toContain("Summary of abandoned work");
			expect((ctx.messages[3] as any).content).toBe("new direction");
		});

		it("complex tree with multiple branches and compaction", () => {
			// Tree:
			//   1 -> 2 -> 3 -> 4 -> compaction(5) -> 6 -> 7 (main path)
			//              \-> 8 -> 9 (abandoned branch)
			//                    \-> branchSummary(10) -> 11 (resumed from 3)
			const entries: SessionEntry[] = [
				msg("1", null, "user", "start"),
				msg("2", "1", "assistant", "r1"),
				msg("3", "2", "user", "q2"),
				msg("4", "3", "assistant", "r2"),
				compaction("5", "4", "Compacted history", "3"),
				msg("6", "5", "user", "q3"),
				msg("7", "6", "assistant", "r3"),
				// Abandoned branch from 3
				msg("8", "3", "user", "wrong path"),
				msg("9", "8", "assistant", "wrong response"),
				// Branch summary resuming from 3
				branchSummary("10", "3", "Tried wrong approach", "9"),
				msg("11", "10", "user", "better approach"),
			];

			// Main path to 7: summary + kept(3,4) + after(6,7)
			const ctxMain = buildSessionContext(entries, "7");
			expect(ctxMain.messages).toHaveLength(5);
			expect((ctxMain.messages[0] as any).summary).toContain("Compacted history");
			expect((ctxMain.messages[1] as any).content).toBe("q2");
			expect((ctxMain.messages[2] as any).content[0].text).toBe("r2");
			expect((ctxMain.messages[3] as any).content).toBe("q3");
			expect((ctxMain.messages[4] as any).content[0].text).toBe("r3");

			// Branch path to 11: 1,2,3 + branch_summary + 11
			const ctxBranch = buildSessionContext(entries, "11");
			expect(ctxBranch.messages).toHaveLength(5);
			expect((ctxBranch.messages[0] as any).content).toBe("start");
			expect((ctxBranch.messages[1] as any).content[0].text).toBe("r1");
			expect((ctxBranch.messages[2] as any).content).toBe("q2");
			expect((ctxBranch.messages[3] as any).summary).toContain("Tried wrong approach");
			expect((ctxBranch.messages[4] as any).content).toBe("better approach");
		});
	});

	describe("edge cases", () => {
		it("uses last entry when leafId not found", () => {
			const entries: SessionEntry[] = [msg("1", null, "user", "hello"), msg("2", "1", "assistant", "hi")];
			const ctx = buildSessionContext(entries, "nonexistent");
			expect(ctx.messages).toHaveLength(2);
		});

		it("handles orphaned entries gracefully", () => {
			const entries: SessionEntry[] = [
				msg("1", null, "user", "hello"),
				msg("2", "missing", "assistant", "orphan"), // parent doesn't exist
			];
			const ctx = buildSessionContext(entries, "2");
			// Should only get the orphan since parent chain is broken
			expect(ctx.messages).toHaveLength(1);
		});

		it("terminates instead of OOMing when the parentId chain forms a cycle", () => {
			// Regression: an old/corrupt session whose entries form a parentId
			// cycle (e.g. duplicate ids overwriting each other in the byId index)
			// previously made the leaf->root walk push entries forever until OOM.
			const entries: SessionEntry[] = [
				msg("a", "b", "user", "first"),
				msg("b", "a", "assistant", "second"), // a <-> b cycle
			];
			const ctx = buildSessionContext(entries, "b");
			// Each entry is visited at most once, so the walk halts.
			expect(ctx.messages.length).toBeLessThanOrEqual(2);
		});

		it("terminates when an entry is its own parent (self-cycle)", () => {
			const entries: SessionEntry[] = [msg("1", null, "user", "root"), msg("2", "2", "assistant", "self-parent")];
			const ctx = buildSessionContext(entries, "2");
			expect(ctx.messages).toHaveLength(1);
		});
	});
});
