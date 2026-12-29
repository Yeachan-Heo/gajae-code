import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, ToolCall, UserMessage } from "@gajae-code/ai";
import { isThinkingPrefixInvalidated } from "@gajae-code/ai/core";
import {
	SessionManager,
	SessionManagerTestHooks,
	type SessionMessageEntry,
} from "@gajae-code/coding-agent/session/session-manager";
import { MemorySessionStorage } from "@gajae-code/coding-agent/session/session-storage";

const tempDirs: string[] = [];
const originalCacheLimitOverride = SessionManagerTestHooks.materializedCacheMaxBytesOverride;

afterEach(async () => {
	SessionManagerTestHooks.materializedCacheMaxBytesOverride = originalCacheLimitOverride;
	for (const dir of tempDirs.splice(0)) {
		await fs.promises.rm(dir, { recursive: true, force: true });
	}
});

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		stopReason,
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

describe("SessionManager lazy resident walks and cold-spill fast paths", () => {
	it("enforces toolCall argument objects when evictedContent is absent and isolates caller mutations", () => {
		const previousNodeEnv = process.env.NODE_ENV;
		for (const env of ["test", "production"]) {
			process.env.NODE_ENV = env;
			try {
				const storage = new MemorySessionStorage();
				const manager = SessionManager.inMemory("/cwd", storage);
				const malformedToolCall = {
					type: "toolCall",
					id: "call-malformed",
					name: "read",
					arguments: "not-an-object",
				} as unknown as ToolCall;
				const validToolCall: ToolCall = {
					type: "toolCall",
					id: "call-valid",
					name: "read",
					arguments: { path: "src/app.ts", nested: { line: 42 } },
				};
				manager.appendMessage(makeAssistantMessage([malformedToolCall, validToolCall], "toolUse"));
				manager.appendCustomMessageEntry("custom-note", [{ type: "text", text: "custom payload" }], true, {
					nested: { label: "canonical-custom-detail" },
				});
				manager.appendModeChange("plan", { nested: { modeKey: "canonical-mode" } });

				const ctx = manager.buildSessionContext();
				expect(manager.getObservabilityStatsForTests().coldSpillReadCount).toBe(0);
				const assistant = ctx.messages[0] as AssistantMessage;
				const repairedCall = assistant.content[0] as ToolCall & {
					incompleteArguments?: boolean;
					incompleteArgumentsReason?: string;
				};
				expect(repairedCall.arguments).toEqual({ recoveryNotice: "not-an-object" });
				expect(repairedCall.incompleteArguments).toBe(true);
				expect(repairedCall.incompleteArgumentsReason).toBe("malformed");

				const intactCall = assistant.content[1] as ToolCall;
				expect(intactCall.arguments).toEqual({ path: "src/app.ts", nested: { line: 42 } });

				// Mutating returned SessionContext must not corrupt canonical state
				(intactCall.arguments as { nested: { line: number } }).nested.line = 999;
				(repairedCall.arguments as { recoveryNotice: string }).recoveryNotice = "tampered";
				const customMsg = ctx.messages[1] as { details?: { nested: { label: string } } };
				if (customMsg.details) customMsg.details.nested.label = "tampered-custom";
				if (ctx.modeData) (ctx.modeData as { nested: { modeKey: string } }).nested.modeKey = "tampered-mode";

				const fresh = manager.buildSessionContext();
				const freshAssistant = fresh.messages[0] as AssistantMessage;
				expect((freshAssistant.content[0] as ToolCall).arguments).toEqual({
					recoveryNotice: "not-an-object",
				});
				expect((freshAssistant.content[1] as ToolCall).arguments).toEqual({
					path: "src/app.ts",
					nested: { line: 42 },
				});
				expect((fresh.messages[1] as { details?: { nested: { label: string } } }).details).toEqual({
					nested: { label: "canonical-custom-detail" },
				});
				expect(fresh.modeData).toEqual({ nested: { modeKey: "canonical-mode" } });
			} finally {
				process.env.NODE_ENV = previousNodeEnv;
			}
		}
	});

	it("preserves buildSessionContext parity across resident text/image blobs, compaction eviction, and branch summaries", async () => {
		const root = makeTempDir("gjc-lazy-resident-parity-");
		const sessionDir = path.join(root, "sessions");
		const largeResidentUser = `resident-user-${"u".repeat(16_384)}`;
		const largeResidentImage = Buffer.from("png-payload-".repeat(200)).toString("base64");
		const largeCompactionSummary = `compaction-summary-${"c".repeat(16_384)}`;
		const largeBranchSummary = `branch-summary-${"b".repeat(16_384)}`;
		const keptAssistantText = `kept-assistant-${"k".repeat(16_384)}`;

		const manager = SessionManager.create(root, sessionDir);
		let reopened: SessionManager | undefined;
		try {
			const oldUserId = manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: `evicted-old-user-${"o".repeat(16_384)}` }],
				timestamp: 1,
			});
			const oldCustomId = manager.appendCustomMessageEntry(
				"side-custom",
				[{ type: "text", text: `evicted-custom-${"s".repeat(16_384)}` }],
				true,
				{ nested: { tag: "side-tag" } },
			);
			const firstKeptId = manager.appendMessage({
				role: "user",
				content: [
					{ type: "text", text: largeResidentUser },
					{ type: "image", data: largeResidentImage, mimeType: "image/png" },
				],
				timestamp: 2,
			});
			manager.appendMessage(
				makeAssistantMessage([
					{ type: "text", text: keptAssistantText },
					{
						type: "toolCall",
						id: "kept-call",
						name: "read",
						arguments: { nested: { file: "kept.ts" } },
					},
				]),
			);
			manager.appendModeChange("execute", { nested: { scope: "live" } });
			const compactionId = manager.appendCompaction(largeCompactionSummary, "short", firstKeptId, 1234);
			const eviction = manager.evictCompactedContent(firstKeptId, compactionId);
			expect(eviction.evictedEntries).toBe(2);

			// Also add an uncovered branch_summary after compaction
			manager.branchWithSummary(compactionId, largeBranchSummary);

			await manager.ensureOnDisk();
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("Expected session file");
			await manager.close();

			reopened = await SessionManager.open(sessionFile);
			const beforeStats = reopened.getObservabilityStatsForTests();
			const ctx = reopened.buildSessionContext();
			const serialized = JSON.stringify(ctx);
			expect(serialized).toContain(largeCompactionSummary);
			expect(serialized).toContain(largeResidentUser);
			expect(serialized).toContain(largeResidentImage);
			expect(serialized).toContain(keptAssistantText);
			expect(serialized).toContain(largeBranchSummary);
			expect(serialized).not.toContain("__gjcResidentBlob");
			expect(serialized).not.toContain("blob:sha256:");
			expect(ctx.modeData).toEqual({ nested: { scope: "live" } });
			expect(reopened.getObservabilityStatsForTests().coldSpillReadCount).toBe(beforeStats.coldSpillReadCount);
			expect(reopened.getObservabilityStatsForTests().pathOnlyContextBuildCount).toBe(
				beforeStats.pathOnlyContextBuildCount + 1,
			);

			// Resident-backed context must rebuild on subsequent calls without leaking mutations
			const keptUser = ctx.messages.find(
				(msg): msg is UserMessage => msg.role === "user" && Array.isArray(msg.content),
			);
			if (!keptUser || !Array.isArray(keptUser.content)) throw new Error("Expected kept user message");
			(keptUser.content[0] as { text: string }).text = "mutated-user-text";
			const ctx2 = reopened.buildSessionContext();
			expect(JSON.stringify(ctx2)).toContain(largeResidentUser);
			expect(JSON.stringify(ctx2)).not.toContain("mutated-user-text");
			expect(reopened.getObservabilityStatsForTests().pathOnlyContextBuildCount).toBe(
				beforeStats.pathOnlyContextBuildCount + 2,
			);

			// Fidelity APIs still rehydrate evicted old user and custom_message entries without mutating internal entries
			const fidelityUser = reopened.getEntryForFidelity(oldUserId);
			expect(fidelityUser?.type).toBe("message");
			expect(JSON.stringify(fidelityUser)).toContain("evicted-old-user-");
			const fidelityCustom = reopened.getEntryForFidelity(oldCustomId);
			expect(fidelityCustom?.type).toBe("custom_message");
			expect(JSON.stringify(fidelityCustom)).toContain("evicted-custom-");

			// Branching onto the evicted custom_message entry triggers cold-spill rehydration on buildSessionContext
			reopened.branch(oldCustomId);
			const sideCtx = reopened.buildSessionContext();
			expect(JSON.stringify(sideCtx)).toContain("evicted-custom-");
			expect(reopened.getObservabilityStatsForTests().coldSpillReadCount).toBeGreaterThan(
				beforeStats.coldSpillReadCount,
			);
		} finally {
			await reopened?.close();
		}
	});

	it("tracks resident sentinel presence accurately across appends, message updates, and cache limit checks", async () => {
		const manager = SessionManager.inMemory();
		try {
			const msgId = manager.appendMessage({ role: "user", content: "small initial message", timestamp: 1 });
			manager.buildSessionContext();
			manager.buildSessionContext();
			// Warm cache hit on sentinel-free session
			expect(manager.getObservabilityStatsForTests().pathOnlyContextBuildCount).toBe(1);

			// Appending a large resident message immediately bypasses context cache
			const residentId = manager.appendMessage({
				role: "user",
				content: `large-${"r".repeat(16_384)}`,
				timestamp: 2,
			});
			manager.buildSessionContext();
			manager.buildSessionContext();
			expect(manager.getObservabilityStatsForTests().pathOnlyContextBuildCount).toBe(3);

			// Replacing the resident message with a small one restores sentinel-free cacheability
			const updated = manager.getEntry(residentId) as SessionMessageEntry;
			updated.message = { role: "user", content: "now small", timestamp: 3 };
			manager.applyEntryMessageUpdates([updated]);
			manager.buildSessionContext();
			manager.buildSessionContext();
			expect(manager.getObservabilityStatsForTests().pathOnlyContextBuildCount).toBe(4);

			// Multi-byte UTF-8 near cache limit still triggers weak demotion accurately
			SessionManagerTestHooks.materializedCacheMaxBytesOverride = 200;
			const utfEntry = manager.getEntry(msgId) as SessionMessageEntry;
			utfEntry.message = { role: "user", content: "한".repeat(80), timestamp: 4 }; // 240 UTF-8 bytes > 200
			manager.applyEntryMessageUpdates([utfEntry]);
			manager.buildSessionContext();
			expect(manager.getObservabilityStatsForTests().materializedCacheDemotedCount).toBe(1);
		} finally {
			await manager.close();
		}
	});

	it("preserves stripUndefinedPlainObjectFields error paths and guards against __proto__ pollution", async () => {
		const manager = SessionManager.inMemory();
		try {
			const protoKey = "__proto__";
			const details = JSON.parse(`{"safe":1,"dropped":null,"${protoKey}":{"polluted":true}}`) as Record<
				string,
				unknown
			>;
			details.dropped = undefined;
			manager.appendCustomMessageEntry("proto-test", "body", true, details);

			expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
			const ctx = manager.buildSessionContext();
			const msg = ctx.messages[0] as { details?: Record<string, unknown> };
			expect(msg.details?.safe).toBe(1);
			expect(Object.hasOwn(msg.details ?? {}, "dropped")).toBe(false);
			expect(Object.hasOwn(msg.details ?? {}, "__proto__")).toBe(true);
			expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

			expect(() =>
				manager.appendCustomMessageEntry("bad-array", "body", true, {
					items: [{ ok: true }, undefined],
				}),
			).toThrow("Session entry contains undefined array item at entry.details.items[1]");
		} finally {
			await manager.close();
		}
	});

	it("preserves kept-turn thinking prefix invalidation across cold and warm cached buildSessionContext calls", async () => {
		const previousNodeEnv = process.env.NODE_ENV;
		for (const env of ["test", "production"]) {
			process.env.NODE_ENV = env;
			const manager = SessionManager.inMemory();
			try {
				manager.appendMessage({ role: "user", content: "earlier turn", timestamp: 1 });
				const firstKeptId = manager.appendMessage(
					makeAssistantMessage([
						{ type: "thinking", thinking: "signed reasoning", thinkingSignature: "sig-1" },
						{ type: "text", text: "kept assistant answer" },
					]),
				);
				manager.appendCompaction("summary", "short", firstKeptId, 100);
				manager.appendMessage({ role: "user", content: "after compaction", timestamp: 2 });
				manager.appendMessage(
					makeAssistantMessage([
						{ type: "thinking", thinking: "fresh reasoning", thinkingSignature: "sig-2" },
						{ type: "text", text: "post-compaction answer" },
					]),
				);

				// First call populates cache; second call serves from warm cache.
				for (const ctx of [manager.buildSessionContext(), manager.buildSessionContext()]) {
					const assistants = ctx.messages.filter((msg): msg is AssistantMessage => msg.role === "assistant");
					expect(assistants.map(msg => isThinkingPrefixInvalidated(msg))).toEqual([true, false]);
				}
			} finally {
				await manager.close();
				process.env.NODE_ENV = previousNodeEnv;
			}
		}
	});
});
