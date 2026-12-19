import { expect, test, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import { withOpenAiRemoteCompactionPreserveData } from "@gajae-code/agent-core/compaction/openai";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { assistantMsg, userMsg } from "./utilities";

test.each([
	"leaf",
	"model-change",
	"model-change-with-messages",
	"prior-compaction",
	"replayable",
	"local",
])("manual compaction handles cold-spilled history: %s", async scenario => {
	const dir = TempDir.createSync("@gjc-remote-reexpand-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	const model =
		scenario === "replayable"
			? getBundledModel("openai", "gpt-5.4")!
			: getBundledModel("anthropic", "claude-sonnet-4-5")!;
	auth.setRuntimeApiKey(model.provider, "test-key");
	const manager = SessionManager.create(dir.path(), dir.path());
	let olderSourceId: string | undefined;
	const olderSource = "Ineligible historical body. ".repeat(400);
	if (scenario === "prior-compaction") {
		olderSourceId = manager.appendMessage(userMsg(olderSource));
		manager.appendMessage(assistantMsg("Older response"));
		const olderKept = manager.appendMessage(userMsg("Older kept question"));
		const olderCompaction = manager.appendCompaction("Older summary", undefined, olderKept, 50000);
		manager.evictCompactedContent(olderKept, olderCompaction);
	}
	const source = "Original architectural decision: use SQLite transactions. ".repeat(400);
	manager.appendMessage({ ...userMsg(source), content: [{ type: "text", text: source }] });
	manager.appendMessage(assistantMsg("Original implementation rationale. ".repeat(400)));
	const kept = manager.appendMessage(userMsg("Recent question"));
	manager.appendMessage(assistantMsg("Recent answer"));
	const summary = "Trailing summary: migration must preserve atomicity.";
	const compaction = manager.appendCompaction(
		summary,
		undefined,
		kept,
		50000,
		undefined,
		false,
		scenario === "local"
			? undefined
			: withOpenAiRemoteCompactionPreserveData(undefined, {
					provider: "openai",
					replacementHistory: [],
					compactionItem: { type: "compaction", encrypted_content: "encrypted" },
				}),
	);
	manager.evictCompactedContent(kept, compaction);
	expect(JSON.stringify(manager.getBranch())).not.toContain(source);
	if (scenario.startsWith("model-change")) manager.appendModelChange(`${model.provider}/${model.id}`);
	const laterSource = "Later architectural follow-up. ".repeat(400);
	if (scenario === "model-change-with-messages") {
		manager.appendMessage(userMsg(laterSource));
		manager.appendMessage(assistantMsg("Later answer"));
	}
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, tools: [], messages: [], systemPrompt: ["Test"] } }),
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.keepRecentTokens": 1 }),
		modelRegistry: registry,
	});
	const spy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: "Reconstructed context",
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: 50000,
	}));
	const fidelitySpy = vi.spyOn(manager, "getBranchForFidelity");
	const entryFidelitySpy = vi.spyOn(manager, "getEntryForFidelity");
	try {
		if (scenario === "replayable" || scenario === "local") {
			await expect(session.compact()).rejects.toThrow();
			expect(spy).not.toHaveBeenCalled();
			expect(fidelitySpy).not.toHaveBeenCalled();
			return;
		}
		await session.compact();
		expect(spy).toHaveBeenCalledTimes(1);
		const preparation = spy.mock.calls[0]![0];
		expect(preparation.previousSummary).toBe(summary);
		expect(JSON.stringify(preparation.messagesToSummarize)).toContain(source);
		expect(JSON.stringify(preparation.messagesToSummarize)).not.toContain("Compacted history content evicted");
		if (scenario === "prior-compaction") {
			expect(fidelitySpy).not.toHaveBeenCalled();
			expect(entryFidelitySpy.mock.calls.some(([id]) => id === olderSourceId)).toBe(false);
			expect(JSON.stringify(preparation.messagesToSummarize)).not.toContain(olderSource);
		}
		if (scenario === "model-change-with-messages") {
			expect(
				JSON.stringify([
					...preparation.messagesToSummarize,
					...preparation.turnPrefixMessages,
					...preparation.recentMessages,
				]),
			).toContain(laterSource);
		}
	} finally {
		entryFidelitySpy.mockRestore();
		fidelitySpy.mockRestore();
		spy.mockRestore();
		await session.dispose();
		await registry.dispose();
		auth.close();
		dir.removeSync();
	}
});
