import { afterEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import type { AgentMessage } from "@gajae-code/agent-core";
import { MemoryBlobStore } from "../src/session/blob-store";
import { SessionManager } from "../src/session/session-manager";
import { MemorySessionStorage } from "../src/session/session-storage";
import {
	buildConversationTitleInput,
	buildConversationTitleInputWithFallback,
	titleSummaryFallbackAllowed,
} from "../src/utils/title-generator";
import { makeAssistantMessage } from "./session-manager/helpers";

function user(content: unknown): AgentMessage {
	return { role: "user", content, timestamp: 0 } as AgentMessage;
}

function assistant(text = "assistant response"): AgentMessage {
	return { role: "assistant", content: [{ type: "text", text }], timestamp: 0 } as AgentMessage;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("buildConversationTitleInput", () => {
	it("returns undefined without non-empty user text", () => {
		expect(buildConversationTitleInput([])).toBeUndefined();
		expect(buildConversationTitleInput([assistant()])).toBeUndefined();
		expect(
			buildConversationTitleInput([
				user("  \n\t"),
				user([
					{ type: "text", text: " \n " },
					{ type: "image", data: "ignored", mimeType: "image/png" },
				]),
			]),
		).toBeUndefined();
	});

	it("extracts string and text-block content while ignoring non-text blocks", () => {
		expect(
			buildConversationTitleInput([
				user("  string content  "),
				user([
					{ type: "text", text: "first block" },
					{ type: "image", data: "ignored", mimeType: "image/png" },
					{ type: "text", text: "second block" },
				]),
			]),
		).toBe("string content\nfirst block\nsecond block");
	});

	it("keeps the first and five most recent qualifying user messages", () => {
		const messages = Array.from({ length: 9 }, (_, index) => user(`Message ${index + 1}`));
		expect(buildConversationTitleInput(messages)).toBe(
			"Message 1\nMessage 5\nMessage 6\nMessage 7\nMessage 8\nMessage 9",
		);
	});

	it("truncates messages longer than 400 characters only", () => {
		expect(buildConversationTitleInput([user("x".repeat(900))])).toBe(`${"x".repeat(400)}…`);
		expect(buildConversationTitleInput([user("y".repeat(400))])).toBe("y".repeat(400));
	});

	it("keeps user-message ordering when assistant messages are interleaved", () => {
		expect(
			buildConversationTitleInput([user("first"), assistant(), user("second"), assistant(), user("third")]),
		).toBe("first\nsecond\nthird");
	});
});

describe("buildConversationTitleInputWithFallback", () => {
	const summary = (text: string, role = "compactionSummary"): AgentMessage =>
		({ role, summary: text, tokensBefore: 0, timestamp: 0 }) as unknown as AgentMessage;

	function persisted(...texts: string[]): SessionManager {
		const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
		for (const text of texts) session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		return session;
	}

	it("returns undefined for a truly empty session", () => {
		expect(buildConversationTitleInputWithFallback([], persisted())).toBeUndefined();
		expect(buildConversationTitleInputWithFallback([], undefined)).toBeUndefined();
	});

	it("gates summary fallback on the current secret-policy scope when secrets are enabled", () => {
		const settings = (enabled: boolean) =>
			({
				get: (key: string) => (key === "secrets.enabled" ? enabled : undefined),
			}) as Parameters<typeof titleSummaryFallbackAllowed>[0];

		expect(titleSummaryFallbackAllowed(settings(false), undefined)).toBe(true);
		expect(titleSummaryFallbackAllowed(settings(true), { isTitleHistoryPolicyCurrent: () => true })).toBe(true);
		expect(titleSummaryFallbackAllowed(settings(true), { isTitleHistoryPolicyCurrent: () => false })).toBe(false);
		expect(titleSummaryFallbackAllowed(settings(true), undefined)).toBe(false);

		const policy = persisted();
		expect(policy.isTitleHistoryPolicyCurrent()).toBe(true);
		expect(
			buildConversationTitleInputWithFallback([summary("Hidden")], policy, undefined, {
				allowSummaryFallback: false,
			}),
		).toBeUndefined();
	});

	it("prefers live user messages, then persisted user text, then the summary", () => {
		const session = persisted("persisted message");
		expect(buildConversationTitleInputWithFallback([user("live message")], session)).toBe("live message");
		expect(buildConversationTitleInputWithFallback([summary("Earlier work")], session)).toBe("persisted message");
		expect(buildConversationTitleInputWithFallback([summary("Earlier work")], persisted())).toBe("Earlier work");
	});

	it("uses the newest eligible summary", () => {
		const messages = [summary("Old context"), summary("Branch context", "branchSummary"), summary("Newest context")];
		expect(buildConversationTitleInputWithFallback(messages, persisted())).toBe("Newest context");
		expect(buildConversationTitleInputWithFallback([summary("Older"), summary("  ")], persisted())).toBe("Older");
	});

	for (const shape of ["string", "blocks"] as const) {
		it(`reads resumed resident ${shape} text after compaction without image reads`, async () => {
			const storage = new MemorySessionStorage();
			const session = SessionManager.create("/cwd", "/sessions", storage);
			const text = "resident prompt ".repeat(4000);
			const id = session.appendMessage({
				role: "user",
				content:
					shape === "string"
						? text
						: [
								{ type: "text", text },
								{ type: "image", data: "a".repeat(60000), mimeType: "image/png" },
							],
				timestamp: 0,
			});
			session.appendMessage(makeAssistantMessage());
			session.appendCompaction("summary", "short", id, 123);
			await session.flush();
			const file = session.getSessionFile()!;
			await session.close();
			const resumed = await SessionManager.open(file, "/sessions", storage);
			try {
				const before = resumed.getObservabilityStatsForTests();
				expect(buildConversationTitleInputWithFallback([summary("summary")], resumed)).toBe(
					`${text.slice(0, 400)}…`,
				);
				const after = resumed.getObservabilityStatsForTests();
				expect(after.residentImageReadCount).toBe(before.residentImageReadCount);
				expect(after.coldSpillReadCount).toBe(before.coldSpillReadCount);
				expect(resumed.isTitleHistoryPolicyCurrent()).toBe(false);
			} finally {
				await resumed.close();
			}
		});
	}

	it("clears title history trust on existing-session switch and history-preserving fork", async () => {
		const storage = new MemorySessionStorage();
		const source = SessionManager.create("/cwd", "/sessions", storage);
		source.setSessionMemoryMode("off");
		const kept = source.appendMessage(makeAssistantMessage());
		source.appendCompaction("compacted secret summary", "short", kept, 123);
		await source.flush();
		const file = source.getSessionFile()!;
		await source.close();

		const switched = SessionManager.create("/cwd", "/sessions", storage);
		try {
			await switched.setSessionFile(file);
			expect(switched.isTitleHistoryPolicyCurrent()).toBe(false);
		} finally {
			await switched.close();
		}

		const forked = SessionManager.create("/cwd", "/sessions", storage);
		forked.setSessionMemoryMode("off");
		const forkKept = forked.appendMessage(makeAssistantMessage());
		forked.appendCompaction("compacted secret summary", "short", forkKept, 123);
		await forked.flush();
		try {
			expect(forked.isTitleHistoryPolicyCurrent()).toBe(true);
			expect(await forked.fork()).toBeDefined();
			expect(forked.isTitleHistoryPolicyCurrent()).toBe(false);
		} finally {
			await forked.close();
		}

		const preparedFork = SessionManager.create("/cwd", "/sessions", storage);
		preparedFork.setSessionMemoryMode("off");
		const preparedKept = preparedFork.appendMessage(makeAssistantMessage());
		preparedFork.appendCompaction("compacted secret summary", "short", preparedKept, 123);
		await preparedFork.flush();
		try {
			expect(preparedFork.isTitleHistoryPolicyCurrent()).toBe(true);
			const prepared = await preparedFork.prepareFork();
			if (!prepared) throw new Error("expected a prepared fork");
			preparedFork.commitPreparedNewSession(prepared);
			expect(preparedFork.isTitleHistoryPolicyCurrent()).toBe(false);
		} finally {
			await preparedFork.close();
		}
	});

	it("bounds the query to first and latest five eligible messages on the active branch", () => {
		const session = persisted(...Array.from({ length: 100 }, (_, index) => `message ${index}`));
		const leaf = session.getLeafId()!;
		session.appendMessage({ role: "user", content: "abandoned branch", timestamp: 0 });
		session.branch(leaf);
		session.appendMessage({ role: "user", content: "  ", timestamp: 0 });
		expect(session.getActiveBranchUserTexts()).toEqual([
			"message 0",
			"message 95",
			"message 96",
			"message 97",
			"message 98",
			"message 99",
		]);
	});

	it("bounds deep active-branch traversal to a constant entry budget", () => {
		const session = persisted(...Array.from({ length: 300 }, (_, index) => `message ${index}`));
		expect(session.getActiveBranchUserTexts()).toEqual([
			"message 44",
			"message 295",
			"message 296",
			"message 297",
			"message 298",
			"message 299",
		]);
	});

	it("skips missing resident text blobs and falls back to the summary", () => {
		for (const shape of ["string", "blocks"] as const) {
			const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
			const lostText = `lost resident prompt ${shape} ${"x".repeat(2048)}`;
			session.appendMessage({
				role: "user",
				content: shape === "string" ? lostText : [{ type: "text", text: lostText }],
				timestamp: 0,
			});
			const lostHash = createHash("sha256").update(lostText, "utf8").digest("hex");
			const originalGetSync = MemoryBlobStore.prototype.getSync;
			vi.spyOn(MemoryBlobStore.prototype, "getSync").mockImplementation(function (
				this: MemoryBlobStore,
				hash: string,
			) {
				if (hash === lostHash) return null;
				return originalGetSync.call(this, hash);
			});
			expect(buildConversationTitleInputWithFallback([summary("safe summary")], session)).toBe("safe summary");
			vi.restoreAllMocks();
		}
	});

	it("uses the summary when resumed pre-compaction user blocks are malformed", async () => {
		const storage = new MemorySessionStorage();
		const session = SessionManager.create("/cwd", "/sessions", storage);
		const id = session.appendMessage({ role: "user", content: "original prompt", timestamp: 0 });
		const kept = session.appendMessage(makeAssistantMessage());
		session.appendCompaction("safe summary", "short", kept, 123);
		await session.flush();
		const file = session.getSessionFile()!;
		await session.close();
		const entries = storage
			.readTextSync(file)
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { id?: string; message?: { content: unknown } });
		for (const entry of entries) {
			if (entry.id === id && entry.message) entry.message.content = [null, false, 42, "invalid", {}];
		}
		storage.writeTextSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		const resumed = await SessionManager.open(file, "/sessions", storage);
		try {
			expect(buildConversationTitleInputWithFallback(resumed.buildSessionContext().messages, resumed)).toBe(
				"safe summary",
			);
		} finally {
			await resumed.close();
		}
	});

	it("uses summary fallback for a cyclic persisted branch", async () => {
		const storage = new MemorySessionStorage();
		const session = SessionManager.create("/cwd", "/sessions", storage);
		const id = session.appendMessage({ role: "user", content: "cyclic prompt", timestamp: 0 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const file = session.getSessionFile()!;
		await session.close();
		const entries = storage
			.readTextSync(file)
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as { id?: string; parentId?: string });
		for (const entry of entries) {
			if (entry.id === id) entry.parentId = id;
		}
		storage.writeTextSync(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		const resumed = await SessionManager.open(file, "/sessions", storage);
		try {
			expect(buildConversationTitleInputWithFallback([summary("safe summary")], resumed)).toBe("safe summary");
		} finally {
			await resumed.close();
		}
	});

	it("skips cold-spilled user entries without resolving branch payloads", () => {
		const session = SessionManager.inMemory("/cwd", new MemorySessionStorage());
		session.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: `spilled-${"u".repeat(520_000)}` },
				{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
			],
			timestamp: Date.now(),
		});
		const firstKeptEntryId = session.appendMessage({ role: "user", content: "kept prompt", timestamp: Date.now() });
		const compactionEntryId = session.appendCompaction("summary", "short", firstKeptEntryId, 123);
		session.evictCompactedContent(firstKeptEntryId, compactionEntryId);
		const before = session.getObservabilityStatsForTests();

		expect(buildConversationTitleInputWithFallback([summary("Refactor auth")], session)).toBe("kept prompt");

		const after = session.getObservabilityStatsForTests();
		expect(after.getBranchMaterializerCallCount).toBe(before.getBranchMaterializerCallCount);
		expect(after.publicMaterializerCallCount).toBe(before.publicMaterializerCallCount);
		expect(after.coldSpillReadCount).toBe(before.coldSpillReadCount);
	});

	it("obfuscates only the messages kept in the digest", () => {
		const session = persisted(...Array.from({ length: 20 }, (_, index) => `message ${index + 1}`));
		const seen: string[] = [];
		const input = buildConversationTitleInputWithFallback([summary("ignored")], session, text => {
			seen.push(text);
			return text.toUpperCase();
		});
		expect(seen).toEqual(["message 1", "message 16", "message 17", "message 18", "message 19", "message 20"]);
		expect(input).toBe(seen.join("\n").toUpperCase());
	});
});
