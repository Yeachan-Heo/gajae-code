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

test("manual re-expansion summarizes cold-spilled source bodies and the trailing summary", async () => {
	const dir = TempDir.createSync("@gjc-remote-reexpand-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	auth.setRuntimeApiKey(model.provider, "test-key");
	const manager = SessionManager.create(dir.path(), dir.path());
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
		withOpenAiRemoteCompactionPreserveData(undefined, {
			provider: "openai",
			replacementHistory: [],
			compactionItem: { type: "compaction", encrypted_content: "encrypted" },
		}),
	);
	manager.evictCompactedContent(kept, compaction);
	expect(JSON.stringify(manager.getBranch())).not.toContain(source);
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
	try {
		await session.compact();
		expect(spy).toHaveBeenCalledTimes(1);
		const preparation = spy.mock.calls[0]![0];
		expect(preparation.previousSummary).toBe(summary);
		expect(JSON.stringify(preparation.messagesToSummarize)).toContain(source);
		expect(JSON.stringify(preparation.messagesToSummarize)).not.toContain("Compacted history content evicted");
	} finally {
		spy.mockRestore();
		await session.dispose();
		await registry.dispose();
		auth.close();
		dir.removeSync();
	}
});
