import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import { type AssistantMessage, getBundledModel, type Model } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as oauth from "@gajae-code/ai/utils/oauth";
import type { OAuthCredentials } from "@gajae-code/ai/utils/oauth/types";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { assistantMsg, userMsg } from "./utilities";

const PROVIDER = "openai-codex";
const USAGE_LIMIT =
	"Summarization failed: Codex error event: The usage limit has been reached (code=usage_limit_reached)";

function oauthCredential(accountId: string): OAuthCredentials & { type: "oauth" } {
	return {
		type: "oauth",
		access: `access-${accountId}`,
		refresh: `refresh-${accountId}`,
		expires: Date.now() + 60 * 60 * 1000,
		accountId,
		email: `${accountId}@example.com`,
	};
}

describe("auto-compaction uses OAuth credentials in backoff", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@compaction-backoff-credential-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		vi.spyOn(oauth, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials[PROVIDER] as OAuthCredentials | undefined;
			if (!credential?.accountId) return null;
			return { apiKey: `oauth-key-${credential.accountId}`, newCredentials: credential };
		});
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage.close();
		tempDir.removeSync();
	});

	function createSession(credentialSessionId?: string): AgentSession {
		const model = getBundledModel(PROVIDER, "gpt-5.4-mini");
		if (!model) throw new Error("Expected bundled test model");
		const settings = Settings.isolated({
			"compaction.keepRecentTokens": 1,
			"retry.maxRetries": 2,
			"retry.baseDelayMs": 1,
		});
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			credentialSessionId,
		});
		for (const [userText, assistantText] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			const user = userMsg(userText);
			const assistant = assistantMsg(assistantText);
			created.agent.appendMessage(user);
			created.sessionManager.appendMessage(user);
			created.agent.appendMessage(assistant);
			created.sessionManager.appendMessage(assistant);
		}
		return created;
	}

	function rowIdForEmail(email: string): number {
		const row = authStorage.listCredentialInventory(PROVIDER).find(entry => entry.email === email);
		if (!row) throw new Error(`No stored credential row for ${email}`);
		return row.id;
	}

	async function markBackedOff(rowId: number, retryAfterMs = 120_000): Promise<number> {
		const result = await authStorage.markUsageLimitReached(PROVIDER, session?.credentialSessionId, {
			rowId,
			retryAfterMs,
		});
		if (result.state !== "marked") throw new Error("Expected credential to be marked usage-limited");
		return result.failedRowId;
	}

	function collectCompactionEnds(target: AgentSession): Array<{ errorMessage?: string; result?: unknown }> {
		const ends: Array<{ errorMessage?: string; result?: unknown }> = [];
		target.subscribe(event => {
			if (event.type === "auto_compaction_end") ends.push(event as (typeof ends)[number]);
		});
		return ends;
	}

	function stubCompact(behavior: "accept" | "usage-limit") {
		return vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model, apiKey) => {
			if (behavior === "usage-limit") throw new Error(USAGE_LIMIT);
			return {
				summary: `summary via ${apiKey}`,
				shortSummary: "short",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: 42,
				details: { provider: model.provider },
			};
		});
	}

	function completionStream(model: Model): AssistantMessageEventStream {
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	}

	it("clears stale backoff after a successful normal turn", async () => {
		const model = getBundledModel(PROVIDER, "gpt-5.4-mini");
		if (!model) throw new Error("Expected bundled test model");
		await authStorage.set(PROVIDER, [oauthCredential("solo")]);
		const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			getApiKey: () => registry.getApiKey(model, session?.credentialSessionId),
			streamFn: requested => completionStream(requested),
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: registry,
		});
		const rowId = rowIdForEmail("solo@example.com");
		await markBackedOff(rowId);
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, model.id)).toBe(false);

		await session.prompt("hello");
		await session.waitForIdle();

		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, model.id)).toBe(true);
		expect(authStorage.getCredentialBackoff(PROVIDER, rowId, model.id)).toBeUndefined();
	});

	it("keeps the missing-credential message when no credential is stored", async () => {
		session = createSession();

		const error = await session.compact().catch((err: unknown) => err);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain(`No available stored credential for ${PROVIDER}.`);
		expect((error as Error).message).toContain("Compaction requires usable credentials");
	});

	it("uses a backoff OAuth account when the provider accepts requests", async () => {
		const model = getBundledModel(PROVIDER, "gpt-5.4-mini");
		if (!model) throw new Error("Expected bundled test model");
		await authStorage.set(PROVIDER, [oauthCredential("solo")]);
		session = createSession();
		const rowId = rowIdForEmail("solo@example.com");
		await markBackedOff(rowId);
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, model.id)).toBe(false);

		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompact("accept");

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(ends).toHaveLength(1);
		expect(ends[0]?.errorMessage).toBeUndefined();
		expect(ends[0]?.result).toBeDefined();
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, model.id)).toBe(true);
		expect(authStorage.getCredentialBackoff(PROVIDER, rowId, model.id)).toBeUndefined();
	});

	it("tries a backoff OAuth account once then reports the reset time without retrying", async () => {
		const model = getBundledModel(PROVIDER, "gpt-5.4-mini");
		if (!model) throw new Error("Expected bundled test model");
		await authStorage.set(PROVIDER, [oauthCredential("solo")]);
		session = createSession();
		const rowId = rowIdForEmail("solo@example.com");
		await markBackedOff(rowId);
		const untilMs = authStorage.getCredentialBackoff(PROVIDER, rowId, model.id)?.untilMs;
		if (untilMs === undefined) throw new Error("Expected credential backoff");
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompact("usage-limit");

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(scheduler.wait).not.toHaveBeenCalled();
		expect(ends).toHaveLength(1);
		const errorMessage = ends[0]?.errorMessage ?? "";
		expect(errorMessage).toContain("usage limit has been reached");
		expect(errorMessage).toContain("temporarily paused");
		expect(errorMessage).toContain("until ");
		expect(errorMessage).toContain(new Date(untilMs).toISOString());
		expect(errorMessage).toContain("switch account");
		expect(errorMessage).toContain("switch model");
	});

	it("prefers an unblocked OAuth account over a blocked one", async () => {
		const model = getBundledModel(PROVIDER, "gpt-5.4-mini");
		if (!model) throw new Error("Expected bundled test model");
		await authStorage.set(PROVIDER, [oauthCredential("first"), oauthCredential("second")]);
		session = createSession();
		const selected = await authStorage.getApiKeyWithCredentialRowId(PROVIDER, session.credentialSessionId, {
			modelId: model.id,
		});
		if (selected.apiKey === undefined || selected.credentialRowId === undefined) {
			throw new Error("Expected an initial stored OAuth credential");
		}
		await markBackedOff(selected.credentialRowId);
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompact("accept");

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(compactSpy.mock.calls[0]?.[2]).not.toBe(selected.apiKey);
		expect(ends).toHaveLength(1);
		expect(ends[0]?.errorMessage).toBeUndefined();
		expect(ends[0]?.result).toBeDefined();
		expect(authStorage.isCredentialAvailable(PROVIDER, selected.credentialRowId, model.id)).toBe(false);
	});
});
