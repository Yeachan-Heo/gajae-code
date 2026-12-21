import { describe, expect, it } from "bun:test";
import type { AssistantMessage, UserMessage } from "@gajae-code/ai";
import { isThinkingPrefixInvalidated, markThinkingPrefixInvalidated } from "@gajae-code/ai/core";
import { obfuscateMessages, SecretObfuscator } from "@gajae-code/coding-agent/secrets/obfuscator";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(content: string): UserMessage {
	return { role: "user", content, timestamp: 1 };
}

function assistant(
	text: string,
	thinking: boolean,
	api: AssistantMessage["api"] = "anthropic-messages",
): AssistantMessage {
	return {
		role: "assistant",
		content: [
			...(thinking ? [{ type: "thinking" as const, thinking: "reasoning", thinkingSignature: "sig" }] : []),
			{ type: "text", text },
		],
		api,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage,
		stopReason: "stop",
		timestamp: 1,
	};
}

function assistants(messages: readonly unknown[]): AssistantMessage[] {
	return messages.filter(
		(message): message is AssistantMessage => (message as { role?: string }).role === "assistant",
	);
}

/** Four turns, then a compaction that keeps the third and fourth, then one turn after it. */
function compactedSession(): { manager: SessionManager; entryMessages: AssistantMessage[] } {
	const manager = SessionManager.inMemory();
	manager.appendMessage(user("one"));
	manager.appendMessage(assistant("first", true));
	manager.appendMessage(user("two"));
	const firstKept = manager.appendMessage(assistant("second", true));
	manager.appendMessage(user("three"));
	manager.appendMessage(assistant("third without thinking", false));
	manager.appendCompaction("summary text", undefined, firstKept, 100);
	manager.appendMessage(user("four"));
	manager.appendMessage(assistant("after the compaction", true));
	const entryMessages = manager
		.getEntries()
		.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []));
	return { manager, entryMessages };
}

describe("turns kept after a compaction summary", () => {
	it("marks only kept assistant turns that carry native thinking", () => {
		const { manager } = compactedSession();

		const messages = manager.buildSessionContext().messages;
		expect(messages.map(message => message.role)).toEqual([
			"compactionSummary",
			"assistant",
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(assistants(messages).map(message => isThinkingPrefixInvalidated(message))).toEqual([true, false, false]);
	});

	it("does not mark or rewrite the stored entries", () => {
		const { manager, entryMessages } = compactedSession();
		const before = JSON.stringify(entryMessages);

		manager.buildSessionContext();

		expect(entryMessages.map(message => isThinkingPrefixInvalidated(message))).toEqual([false, false, false, false]);
		expect(
			JSON.stringify(
				manager
					.getEntries()
					.flatMap(entry =>
						entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
					),
			),
		).toBe(before);
		const keptCopy = assistants(manager.buildSessionContext().messages)[0];
		expect(keptCopy.content).toEqual(entryMessages[1].content);
	});

	it("marks nothing in a session that was never compacted", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("one"));
		manager.appendMessage(assistant("first", true));

		expect(
			assistants(manager.buildSessionContext().messages).map(message => isThinkingPrefixInvalidated(message)),
		).toEqual([false]);
	});

	it("does not mark turns of another provider API", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(user("one"));
		const kept = manager.appendMessage(assistant("kept", true, "openai-completions"));
		manager.appendCompaction("summary text", undefined, kept, 100);

		expect(
			assistants(manager.buildSessionContext().messages).map(message => isThinkingPrefixInvalidated(message)),
		).toEqual([false]);
	});

	it("preserves kept and later signed thinking only when each entry has durable provenance", () => {
		const manager = SessionManager.inMemory();
		const preserveData = {
			anthropicNativeCompaction: {
				provider: "anthropic",
				endpoint: "https://api.anthropic.com",
				block: { type: "compaction", content: "Signed summary.", signature: "sig-block" },
				prefixComplete: true,
			},
		};
		manager.appendMessage(user("one"));
		const unprovenKept = manager.appendMessage(assistant("unproven kept", true));
		manager.appendMessage(user("two"));
		const provenKept = manager.appendMessage(assistant("proven kept", true), {
			thinkingPrefixProvenance: "durable-v1",
		});
		manager.appendCompaction("Signed summary.", undefined, unprovenKept, 100, undefined, false, preserveData);
		void provenKept;
		manager.appendMessage(user("three"));
		manager.appendMessage(assistant("base version turn", true));
		manager.appendMessage(assistant("head turn", true), { thinkingPrefixProvenance: "durable-v1" });

		const assistantsInContext = assistants(manager.buildSessionContext().messages);
		expect(assistantsInContext.map(message => isThinkingPrefixInvalidated(message))).toEqual([
			true,
			false,
			true,
			false,
		]);
	});

	it("does not preserve signed thinking after a recovered audit message is inserted", () => {
		const manager = SessionManager.inMemory();
		const auditEntryId = manager.appendCustomMessageEntry(
			"fresh-audit-shared",
			"AUDIT_REPORT",
			true,
			undefined,
			"user",
		);
		manager.appendMessage(user("one"));
		const provenKept = manager.appendMessage(assistant("proven kept", true), {
			thinkingPrefixProvenance: "durable-v1",
		});
		manager.appendCompaction("Signed summary.", undefined, provenKept, 100, undefined, false, {
			anthropicNativeCompaction: {
				provider: "anthropic",
				endpoint: "https://api.anthropic.com",
				block: { type: "compaction", content: "Signed summary.", signature: "sig-block" },
				prefixComplete: true,
			},
			freshAuditContext: { entryId: auditEntryId, markdown: "AUDIT_REPORT" },
		});

		const messages = manager.buildSessionContext().messages;
		expect(messages[1]).toMatchObject({ role: "custom", customType: "fresh-audit-context" });
		expect(assistants(messages).map(message => isThinkingPrefixInvalidated(message))).toEqual([true]);
	});

	it("keeps the mark on the copy made for the outbound secret mask", () => {
		const secret = "hunter2-secret";
		const marked: AssistantMessage = assistant(`contains ${secret}`, true);
		markThinkingPrefixInvalidated(marked);
		const unmarked: AssistantMessage = assistant(`contains ${secret}`, true);

		const masked = obfuscateMessages(new SecretObfuscator([{ type: "plain", content: secret }]), [marked, unmarked]);

		expect(masked[0]).not.toBe(marked);
		expect(JSON.stringify(masked[0])).not.toContain(secret);
		expect(isThinkingPrefixInvalidated(masked[0] as AssistantMessage)).toBe(true);
		expect(isThinkingPrefixInvalidated(masked[1] as AssistantMessage)).toBe(false);
	});
});
