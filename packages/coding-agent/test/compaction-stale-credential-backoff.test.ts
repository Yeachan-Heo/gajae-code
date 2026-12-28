import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import { type AssistantMessage, getBundledModel, type UsageLimit, type UsageProvider } from "@gajae-code/ai";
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
const MODEL_ID = "gpt-5.4-mini";
const USAGE_LIMIT =
	"Summarization failed: Codex error event: The usage limit has been reached (code=usage_limit_reached)";

describe("auto-compaction with credential backoff", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let usageReportMode: "ok" | "exhausted" | "disabled" | "reset-only" = "ok";
	let rankingStrategyEnabled = false;
	const savedEnv: Record<string, string | undefined> = {};

	function oauthCredential(accountId: string) {
		return {
			type: "oauth" as const,
			access: `access-${accountId}`,
			refresh: `refresh-${accountId}`,
			expires: Date.now() + 60 * 60 * 1000,
			accountId,
			email: `${accountId}@example.com`,
		};
	}

	function formatLocalTime(timestamp: number): string {
		const until = new Date(timestamp);
		const sameDay = until.toDateString() === new Date().toDateString();
		return until.toLocaleString(undefined, {
			...(sameDay ? {} : { month: "short", day: "numeric" }),
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
		});
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("@compaction-stale-backoff-");
		for (const key of ["HOME", "GJC_CODING_AGENT_DIR", "GJC_AGENT_DIR", "OPENAI_BASE_URL", "OPENAI_API_KEY"]) {
			savedEnv[key] = process.env[key];
		}
		process.env.HOME = tempDir.path();
		process.env.GJC_CODING_AGENT_DIR = path.join(tempDir.path(), ".gjc-coding-agent");
		process.env.GJC_AGENT_DIR = path.join(tempDir.path(), ".gjc");
		delete process.env.OPENAI_BASE_URL;
		delete process.env.OPENAI_API_KEY;
		usageReportMode = "ok";
		rankingStrategyEnabled = false;
		vi.spyOn(oauth, "refreshOAuthToken").mockImplementation(async (_provider, credential) => credential);
		vi.spyOn(oauth, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials[PROVIDER] as OAuthCredentials | undefined;
			if (!credential) return null;
			return { apiKey: credential.access, newCredentials: credential };
		});
		const usageProvider: UsageProvider = {
			id: PROVIDER,
			async fetchUsage(params) {
				const accountId = params.credential.accountId ?? "unknown";
				const scope = { provider: PROVIDER, accountId };
				const limits: UsageLimit[] =
					usageReportMode === "disabled"
						? [
								{
									id: `disabled-${accountId}`,
									label: "5 Hour",
									scope,
									window: { id: "5h", label: "5 Hour", resetsAt: Date.now() + 60 * 60 * 1000 },
									amount: { unit: "percent" as const },
									status: "unknown" as const,
									disabled: true,
								},
							]
						: usageReportMode === "reset-only"
							? [
									{
										id: `reset-only-${accountId}`,
										label: "Requests",
										scope,
										window: { id: "5h", label: "5 Hour", resetsAt: Date.now() + 60 * 60 * 1000 },
										amount: { unit: "percent" as const },
										status: "unknown" as const,
									},
								]
							: [
									{
										id: `requests-${accountId}`,
										label: "Requests",
										scope,
										amount: {
											unit: "requests" as const,
											used: usageReportMode === "exhausted" ? 100 : 10,
											limit: 100,
										},
										status: usageReportMode === "exhausted" ? "exhausted" : "ok",
									},
								];
				return {
					provider: PROVIDER,
					fetchedAt: Date.now(),
					limits,
				};
			},
		};
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"), {
			usageProviderResolver: provider => (provider === PROVIDER ? usageProvider : undefined),
			rankingStrategyResolver: provider =>
				provider === PROVIDER && rankingStrategyEnabled
					? {
							findWindowLimits: () => ({}),
							windowDefaults: { primaryMs: 5 * 60 * 60 * 1000, secondaryMs: 7 * 24 * 60 * 60 * 1000 },
						}
					: undefined,
		});
		await authStorage.set(PROVIDER, [oauthCredential("account-1")]);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		authStorage.close();
		tempDir.removeSync();
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	function createSession(options?: { modelRoleDefault?: string }): AgentSession {
		const model = getBundledModel(PROVIDER, MODEL_ID);
		if (!model) throw new Error("Expected bundled test model");
		const settings = Settings.isolated({
			"compaction.keepRecentTokens": 1,
			"retry.maxRetries": 2,
			"retry.baseDelayMs": 1,
		});
		if (options?.modelRoleDefault) settings.setModelRole("default", options.modelRoleDefault);
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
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

	function collectCompactionEnds(target: AgentSession): Array<{ errorMessage?: string; result?: unknown }> {
		const ends: Array<{ errorMessage?: string; result?: unknown }> = [];
		target.subscribe(event => {
			if (event.type === "auto_compaction_end") ends.push(event as (typeof ends)[number]);
		});
		return ends;
	}

	async function markSoleAccountBlocked(retryAfterMs = 60 * 60 * 1000): Promise<number> {
		return markAccountBlocked(MODEL_ID, retryAfterMs);
	}

	async function markAccountBlocked(modelId: string | undefined, retryAfterMs = 60 * 60 * 1000): Promise<number> {
		const row = authStorage.listCredentialInventory(PROVIDER)[0];
		if (!row) throw new Error("Expected one stored credential");
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId: row.id,
			retryAfterMs,
			...(modelId === undefined ? {} : { modelId }),
		});
		return row.id;
	}

	function stubCompactSuccess() {
		return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "summary",
			shortSummary: "short",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 42,
			details: { provider: PROVIDER },
		}));
	}

	it("runs auto-compaction on the sole OAuth account blocked by stale usage-limit backoff", async () => {
		const rowId = await markSoleAccountBlocked();
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
		session = createSession();
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompactSuccess();

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(ends).toHaveLength(1);
		expect(ends[0]?.errorMessage).toBeUndefined();
		expect(ends[0]?.result).toBeDefined();
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(true);
	});

	it("makes one attempt for a truly exhausted sole account and explains the reset time", async () => {
		const rowId = await markSoleAccountBlocked(45 * 60 * 1000);
		const untilMs = authStorage.getCredentialBackoff(PROVIDER, rowId, MODEL_ID)?.untilMs;
		if (untilMs === undefined) throw new Error("Expected a recorded backoff");
		session = createSession();
		const ends = collectCompactionEnds(session);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error(USAGE_LIMIT));

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(ends).toHaveLength(1);
		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain("Auto-compaction paused");
		expect(message).toContain("reached its usage limit");
		expect(message).toContain(`until ${formatLocalTime(untilMs)}`);
		expect(message).toContain("/credential");
		expect(message).toContain("/model");
		expect(message).toContain(USAGE_LIMIT);
		expect(message).not.toContain("No available stored credential");
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
	});

	it("includes the date when the reset is on another day", async () => {
		const rowId = await markSoleAccountBlocked(3 * 24 * 60 * 60 * 1000);
		const untilMs = authStorage.getCredentialBackoff(PROVIDER, rowId, MODEL_ID)?.untilMs;
		if (untilMs === undefined) throw new Error("Expected a recorded backoff");
		session = createSession();
		const ends = collectCompactionEnds(session);
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error(USAGE_LIMIT));

		await session.runIdleCompaction();

		const message = ends[0]?.errorMessage ?? "";
		const date = new Date(untilMs).toLocaleDateString(undefined, { month: "short", day: "numeric" });
		expect(message).toContain(`until ${date}`);
		expect(message).toContain(formatLocalTime(untilMs));
	});

	it("prefers a free account over a blocked one", async () => {
		await authStorage.set(PROVIDER, [oauthCredential("account-1"), oauthCredential("account-2")]);
		const snapshot = authStorage.exportSnapshot().credentials;
		const blockedRow = snapshot.find(
			entry =>
				entry.provider === PROVIDER &&
				entry.credential.type === "oauth" &&
				entry.credential.accountId === "account-1",
		);
		const healthyRow = snapshot.find(
			entry =>
				entry.provider === PROVIDER &&
				entry.credential.type === "oauth" &&
				entry.credential.accountId === "account-2",
		);
		if (!blockedRow || !healthyRow) throw new Error("Expected two stored OAuth credentials");
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId: blockedRow.id,
			retryAfterMs: 60 * 60 * 1000,
			modelId: MODEL_ID,
		});
		session = createSession();
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompactSuccess();

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(compactSpy.mock.calls[0]?.[2]).toBe("access-account-2");
		expect(ends[0]?.errorMessage).toBeUndefined();
		expect(authStorage.isCredentialAvailable(PROVIDER, blockedRow.id, MODEL_ID)).toBe(false);
		expect(authStorage.isCredentialAvailable(PROVIDER, healthyRow.id, MODEL_ID)).toBe(true);
	});

	it("tries the sole selectable blocked account when another inventory row cannot serve the candidate", async () => {
		await authStorage.set(PROVIDER, [
			oauthCredential("account-1"),
			{ ...oauthCredential("account-2"), origin: "https://other.example" },
		]);
		const blockedRow = authStorage
			.listCredentialInventory(PROVIDER)
			.find(row => row.email === "account-1@example.com");
		if (!blockedRow) throw new Error("Expected account-1 credential");
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId: blockedRow.id,
			retryAfterMs: 60 * 60 * 1000,
			modelId: MODEL_ID,
		});
		session = createSession();
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompactSuccess();

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(ends).toHaveLength(1);
		expect(ends[0]?.errorMessage).toBeUndefined();
		expect(ends[0]?.result).toBeDefined();
		expect(authStorage.isCredentialAvailable(PROVIDER, blockedRow.id, MODEL_ID)).toBe(true);
	});

	it("does not try one blocked account when another selectable account is also blocked", async () => {
		await authStorage.set(PROVIDER, [oauthCredential("account-1"), oauthCredential("account-2")]);
		for (const row of authStorage.listCredentialInventory(PROVIDER)) {
			await authStorage.markUsageLimitReached(PROVIDER, undefined, {
				rowId: row.id,
				retryAfterMs: 60 * 60 * 1000,
				modelId: MODEL_ID,
			});
		}
		session = createSession();
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompactSuccess();

		await session.runIdleCompaction();

		expect(compactSpy).not.toHaveBeenCalled();
		expect(ends[0]?.errorMessage).toContain("Auto-compaction paused");
	});

	it("sanitizes and bounds provider error detail in a paused error", async () => {
		await markSoleAccountBlocked(45 * 60 * 1000);
		const rawError = `${USAGE_LIMIT}\n\x1b[2J\x1b[H spoof \u202e${"x".repeat(500)}`;
		session = createSession();
		const ends = collectCompactionEnds(session);
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error(rawError));

		await session.runIdleCompaction();

		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain("Provider error:");
		expect(message).not.toContain("\x1b");
		expect(message).not.toContain("\n");
		expect(message).not.toContain("\u202e");
		const detail = message.split("Provider error: ")[1] ?? "";
		expect(detail.length).toBeLessThanOrEqual(300);
	});

	it("redacts an attempted credential echoed by a paused provider error", async () => {
		await markSoleAccountBlocked(45 * 60 * 1000);
		session = createSession();
		const ends = collectCompactionEnds(session);
		vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error(`${USAGE_LIMIT} echoed access-account-1`));

		await session.runIdleCompaction();

		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain("Provider error:");
		expect(message).not.toContain("access-account-1");
		expect(message).toContain("credential details withheld");
	});

	it("does not reopen a wide-blocked account for a later compaction model candidate", async () => {
		await markAccountBlocked(undefined);
		session = createSession({ modelRoleDefault: `${PROVIDER}/gpt-5.4` });
		const ends = collectCompactionEnds(session);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error(USAGE_LIMIT));

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain("Auto-compaction paused");
		expect(message).toContain("2 compaction candidates failed");
	});

	it("does not reopen an account for a later candidate after the first candidate's failure records a wide block", async () => {
		const rowId = await markSoleAccountBlocked();
		usageReportMode = "exhausted";
		rankingStrategyEnabled = true;
		session = createSession({ modelRoleDefault: `${PROVIDER}/gpt-5.4` });
		const ends = collectCompactionEnds(session);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error(USAGE_LIMIT));

		await session.runIdleCompaction();

		expect(authStorage.hasWideUsageLimitBackoff(PROVIDER, rowId)).toBe(true);
		expect(compactSpy).toHaveBeenCalledTimes(1);
		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain("Auto-compaction paused");
		expect(message).toContain("2 compaction candidates failed");
	});

	it("shows the pinned account's reset time when a hard pin holds a later-expiring paused account", async () => {
		await authStorage.set(PROVIDER, [oauthCredential("account-1"), oauthCredential("account-2")]);
		const inventory = authStorage.listCredentialInventory(PROVIDER);
		const pinnedRow = inventory.find(row => row.email === "account-1@example.com");
		const otherRow = inventory.find(row => row.email === "account-2@example.com");
		if (!pinnedRow || !otherRow) throw new Error("Expected two stored credentials");
		authStorage.setRuntimeCredentialSelector(PROVIDER, { kind: "id", value: String(pinnedRow.id) });
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId: pinnedRow.id,
			retryAfterMs: 3 * 60 * 60 * 1000,
			modelId: MODEL_ID,
		});
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId: otherRow.id,
			retryAfterMs: 30 * 60 * 1000,
			modelId: MODEL_ID,
		});
		const pinnedUntil = authStorage.getCredentialBackoff(PROVIDER, pinnedRow.id, MODEL_ID)?.untilMs;
		const otherUntil = authStorage.getCredentialBackoff(PROVIDER, otherRow.id, MODEL_ID)?.untilMs;
		if (pinnedUntil === undefined || otherUntil === undefined) throw new Error("Expected recorded backoffs");
		session = createSession();
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompactSuccess();

		await session.runIdleCompaction();

		expect(compactSpy).not.toHaveBeenCalled();
		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain("Auto-compaction paused");
		expect(message).toContain(`until ${formatLocalTime(pinnedUntil)}`);
		expect(message).not.toContain(formatLocalTime(otherUntil));
	});

	it("does not recommend /credential when a hard session credential pin is active", async () => {
		await authStorage.set(PROVIDER, [oauthCredential("account-1"), oauthCredential("account-2")]);
		session = createSession();
		const pinnedRow = authStorage
			.listCredentialInventory(PROVIDER)
			.find(row => row.email === "account-1@example.com");
		if (!pinnedRow) throw new Error("Expected account-1 credential");
		authStorage.setSessionCredentialSelector(session.credentialSessionId, PROVIDER, {
			kind: "id",
			value: String(pinnedRow.id),
		});
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId: pinnedRow.id,
			retryAfterMs: 3 * 60 * 60 * 1000,
			modelId: MODEL_ID,
		});
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompactSuccess();

		await session.runIdleCompaction();

		expect(compactSpy).not.toHaveBeenCalled();
		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain("Auto-compaction paused");
		expect(message).toContain("hard credential pin");
		expect(message).toContain("/model");
		expect(message).not.toContain("/credential");
	});

	it("derives unpinned pause guidance only from rows selectable for the candidate", async () => {
		await authStorage.set(PROVIDER, [
			{ ...oauthCredential("account-1"), origin: "https://other.example" },
			oauthCredential("account-2"),
		]);
		const inventory = authStorage.listCredentialInventory(PROVIDER);
		const otherRow = inventory.find(row => row.email === "account-1@example.com");
		const selectableRow = inventory.find(row => row.email === "account-2@example.com");
		if (!otherRow || !selectableRow) throw new Error("Expected two stored credentials");
		const invalidated = await authStorage.invalidateCredentialMatching(PROVIDER, "access-account-1");
		expect(invalidated).toBe(true);
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId: selectableRow.id,
			retryAfterMs: 3 * 60 * 60 * 1000,
			modelId: MODEL_ID,
		});
		const otherUntil = authStorage.getCredentialBackoff(PROVIDER, otherRow.id, MODEL_ID)?.untilMs;
		const selectableUntil = authStorage.getCredentialBackoff(PROVIDER, selectableRow.id, MODEL_ID)?.untilMs;
		if (otherUntil === undefined || selectableUntil === undefined) throw new Error("Expected recorded backoffs");
		expect(otherUntil).toBeLessThan(selectableUntil);
		session = createSession();
		const ends = collectCompactionEnds(session);
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error(USAGE_LIMIT));

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(1);
		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain("Auto-compaction paused");
		expect(message).toContain("reached its usage limit");
		expect(message).toContain(`until ${formatLocalTime(selectableUntil)}`);
		expect(message).not.toContain(formatLocalTime(otherUntil));
	});

	it("clears a stale usage-limit block after a successful provider response", async () => {
		const rowId = await markSoleAccountBlocked();
		session = createSession();
		const apiKey = await session.resolveRequestOAuthCredential(PROVIDER, () =>
			authStorage.getApiKey(PROVIDER, session!.credentialSessionId, { modelId: MODEL_ID }),
		);
		expect(apiKey).toBe("access-account-1");
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
		const accepted: AssistantMessage = assistantMsg("accepted");
		accepted.provider = PROVIDER;
		accepted.model = MODEL_ID;
		accepted.credentialId = rowId;
		await session.agent.emitExternalEvent({ type: "message_end", message: accepted }, { awaitCanonical: true });

		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(true);
	});

	it("clears only the completed request's credential row, not the session's latest resolved row", async () => {
		await authStorage.set(PROVIDER, [oauthCredential("account-1"), oauthCredential("account-2")]);
		const inventory = authStorage.listCredentialInventory(PROVIDER);
		const rowA = inventory.find(row => row.email === "account-1@example.com");
		const rowB = inventory.find(row => row.email === "account-2@example.com");
		if (!rowA || !rowB) throw new Error("Expected two stored credentials");
		session = createSession();
		const resolvedB = await session.resolveRequestOAuthCredential(PROVIDER, () =>
			authStorage.getApiKey(PROVIDER, session!.credentialSessionId, {
				modelId: MODEL_ID,
				credentialSelector: { kind: "id", value: String(rowB.id) },
			}),
		);
		expect(resolvedB).toBe("access-account-2");
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId: rowA.id,
			retryAfterMs: 60 * 60 * 1000,
			modelId: MODEL_ID,
		});
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId: rowB.id,
			retryAfterMs: 60 * 60 * 1000,
			modelId: MODEL_ID,
		});
		const accepted: AssistantMessage = assistantMsg("accepted");
		accepted.provider = PROVIDER;
		accepted.model = MODEL_ID;
		accepted.credentialId = rowA.id;

		await session.agent.emitExternalEvent({ type: "message_end", message: accepted }, { awaitCanonical: true });

		expect(authStorage.isCredentialAvailable(PROVIDER, rowA.id, MODEL_ID)).toBe(true);
		expect(authStorage.isCredentialAvailable(PROVIDER, rowB.id, MODEL_ID)).toBe(false);
	});

	it("keeps a model-scoped block when another model succeeds", async () => {
		const rowId = await markSoleAccountBlocked();
		authStorage.recordRequestSuccess(PROVIDER, rowId, "gpt-5.4");
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
		expect(authStorage.getCredentialBackoff(PROVIDER, rowId, MODEL_ID)).toMatchObject({ usageLimit: true });

		authStorage.recordRequestSuccess(PROVIDER, rowId, MODEL_ID);
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(true);
	});

	it("reports a non-usage-limit pause without guessing a usage limit", async () => {
		const rowId = authStorage.listCredentialInventory(PROVIDER)[0]?.id;
		if (rowId === undefined) throw new Error("Expected one stored credential");
		const invalidated = await authStorage.invalidateCredentialMatching(PROVIDER, "access-account-1");
		expect(invalidated).toBe(true);
		expect(authStorage.getCredentialBackoff(PROVIDER, rowId, MODEL_ID)?.usageLimit).toBe(false);
		session = createSession();
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompactSuccess();

		await session.runIdleCompaction();

		expect(compactSpy).not.toHaveBeenCalled();
		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain("Auto-compaction paused");
		expect(message).toContain("is temporarily paused until ");
		expect(message).toContain("/credential");
		expect(message).toContain("/model");
		expect(message).not.toContain("usage limit");
		expect(message).not.toContain("No available stored credential");
	});

	it("points to login when no credential is stored", async () => {
		await authStorage.set(PROVIDER, []);
		session = createSession();
		const ends = collectCompactionEnds(session);
		const compactSpy = stubCompactSuccess();

		await session.runIdleCompaction();

		expect(compactSpy).not.toHaveBeenCalled();
		const message = ends[0]?.errorMessage ?? "";
		expect(message).toContain(`No available stored credential for ${PROVIDER}`);
		expect(message).toContain(`/login ${PROVIDER}`);
		expect(message).not.toContain("temporarily paused");
		expect(message).not.toContain("usage limit");
	});

	it("clears a stale usage-limit block when a fresh usage report shows quota", async () => {
		const rowId = await markSoleAccountBlocked();
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);

		await authStorage.fetchUsageReports({ provider: PROVIDER, logDetails: false });

		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(true);
	});

	it("clears an API-key usage-limit block when a fresh usage report shows quota", async () => {
		await authStorage.set(PROVIDER, [{ type: "api_key", key: "codex-api-key" }]);
		const rowId = authStorage.listCredentialInventory(PROVIDER).find(row => !row.disabled)?.id;
		if (rowId === undefined) throw new Error("Expected one stored credential");
		await authStorage.markUsageLimitReached(PROVIDER, undefined, {
			rowId,
			retryAfterMs: 60 * 60 * 1000,
			modelId: MODEL_ID,
		});
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);

		await authStorage.fetchUsageReports({ provider: PROVIDER, logDetails: false });

		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(true);
	});

	it("keeps a wide usage-limit block when a usage report has only disabled unknown limits", async () => {
		const rowId = await markAccountBlocked(undefined);
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
		usageReportMode = "disabled";

		await authStorage.fetchUsageReports({ provider: PROVIDER, logDetails: false });

		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
		expect(authStorage.getCredentialBackoff(PROVIDER, rowId, MODEL_ID)).toMatchObject({ usageLimit: true });
	});

	it("clears a wide usage-limit block when a usage report shows available quota", async () => {
		const rowId = await markAccountBlocked(undefined);
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);

		await authStorage.fetchUsageReports({ provider: PROVIDER, logDetails: false });

		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(true);
	});

	it("keeps a model-scoped usage-limit block when a usage report has only reset-only unknown windows", async () => {
		const rowId = await markSoleAccountBlocked();
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
		usageReportMode = "reset-only";

		await authStorage.fetchUsageReports({ provider: PROVIDER, logDetails: false });

		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
	});

	for (const [label, applyOverride] of [
		["runtime", () => authStorage.setRuntimeApiKey(PROVIDER, "runtime-override-key")],
		["literal config", () => authStorage.setConfigApiKey(PROVIDER, "config-override-key")],
	] as const) {
		it(`does not clear a stored account's block when a ${label} override request succeeds`, async () => {
			const rowId = await markSoleAccountBlocked();
			session = createSession();
			const storedKey = await session.resolveRequestOAuthCredential(PROVIDER, () =>
				authStorage.getApiKey(PROVIDER, session!.credentialSessionId, { modelId: MODEL_ID }),
			);
			expect(storedKey).toBe("access-account-1");
			applyOverride();
			const overrideKey = await session.resolveRequestOAuthCredential(PROVIDER, () =>
				authStorage.getApiKey(PROVIDER, session!.credentialSessionId, { modelId: MODEL_ID }),
			);
			expect(overrideKey).not.toBe("access-account-1");

			const accepted = assistantMsg("accepted");
			accepted.provider = PROVIDER;
			accepted.model = MODEL_ID;
			await session.agent.emitExternalEvent({ type: "message_end", message: accepted }, { awaitCanonical: true });

			expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
		});
	}

	it("preserves an auth-failure block when a usage report clears a longer usage-limit block", async () => {
		const rowId = await markAccountBlocked(undefined, 60 * 60 * 1000);
		await authStorage.invalidateCredentialMatching(PROVIDER, "access-account-1");
		expect(authStorage.getCredentialBackoff(PROVIDER, rowId, MODEL_ID)).toMatchObject({ usageLimit: false });

		await authStorage.fetchUsageReports({ provider: PROVIDER, logDetails: false });

		expect(authStorage.isCredentialAvailable(PROVIDER, rowId, MODEL_ID)).toBe(false);
		expect(authStorage.getCredentialBackoff(PROVIDER, rowId, MODEL_ID)).toMatchObject({ usageLimit: false });
	});
});
