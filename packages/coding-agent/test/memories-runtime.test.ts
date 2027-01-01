import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { estimateTextTokensHeuristic } from "@gajae-code/agent-core/compaction";
import type { Model } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	getMemoryRoot,
	startMemoryStartupTask,
} from "@gajae-code/coding-agent/memories";
import * as memoryStorage from "@gajae-code/coding-agent/memories/storage";
import { localBackend } from "@gajae-code/coding-agent/memory-backend";
import { getAgentDbPath, Snowflake } from "@gajae-code/utils";
import fc from "fast-check";
import { retryUntil } from "../../utils/test/helpers/wait-for";
import { createAssistantMessage } from "./helpers/agent-session-setup";

interface SessionFixture {
	agentDir: string;
	sessionDir: string;
	sessionFile: string;
	settings: Settings;
	session: any;
	modelRegistry: any;
	model: Model;
}

const createdDirs = new Set<string>();

async function makeTempDir(prefix: string): Promise<string> {
	const dir = path.join(os.tmpdir(), `${prefix}-${Snowflake.next()}`);
	await fs.mkdir(dir, { recursive: true });
	createdDirs.add(dir);
	return dir;
}

function createModel(
	id = "test-model",
	reasoning = false,
	limits: { maxTokens?: number; contextWindow?: number } = { contextWindow: 32_000 },
): Model {
	return {
		provider: "openai",
		id,
		name: id,
		reasoning,
		...(reasoning ? { thinking: { mode: "effort", minLevel: ai.Effort.Low, maxLevel: ai.Effort.High } } : {}),
		...(limits.contextWindow !== undefined ? { contextWindow: limits.contextWindow } : {}),
		...(limits.maxTokens !== undefined ? { maxTokens: limits.maxTokens } : {}),
	} as Model;
}

function consolidatedResponse(): ai.AssistantMessage {
	return createAssistantMessage(JSON.stringify({ memory_md: "# Memory", memory_summary: "Summary", skills: [] }));
}

/** Run phase 1 + phase 2 for one rollout and return the phase 2 request. */
async function runPhase2(
	fx: SessionFixture,
	threadId: string,
	phase2Response: ai.AssistantMessage,
	rawMemory?: string,
): Promise<{ input: string; options: ai.SimpleStreamOptions | undefined }> {
	await writeRollout(fx, threadId);
	const stage1 = rawMemory
		? createAssistantMessage(
				JSON.stringify({ rollout_summary: `Summary ${threadId}`, rollout_slug: threadId, raw_memory: rawMemory }),
			)
		: stage1Response(threadId);
	const completeSpy = vi
		.spyOn(ai, "completeSimple")
		.mockResolvedValueOnce(stage1)
		.mockResolvedValueOnce(phase2Response);

	startMemoryStartupTask({
		session: fx.session,
		settings: fx.settings,
		modelRegistry: fx.modelRegistry,
		agentDir: fx.agentDir,
		taskDepth: 0,
	});

	await waitFor(() => expect(completeSpy).toHaveBeenCalledTimes(2));
	const [, context, options] = completeSpy.mock.calls[1] ?? [];
	const content = context?.messages[0]?.content;
	const input = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
	return { input, options };
}

async function seedPhase2Thread(
	fx: SessionFixture,
	threadId: string,
	rolloutSlug: string | null,
	summary: string,
): Promise<void> {
	const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
	memoryStorage.upsertThreads(db, [
		{
			id: threadId,
			updatedAt: 100,
			rolloutPath: path.join(fx.sessionDir, "seed.jsonl"),
			cwd: fx.session.sessionManager.getCwd(),
			sourceKind: "cli",
		},
	]);
	db.prepare(
		"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
	).run(threadId, 100, `raw ${summary}`, summary, rolloutSlug, 100);
	memoryStorage.enqueueGlobalWatermark(db, 100, fx.session.sessionManager.getCwd(), {
		forceDirtyWhenNotAdvanced: true,
	});
	memoryStorage.closeMemoryDb(db);
}

function legacyRolloutStem(threadId: string, rolloutSlug: string | null): string {
	if (!rolloutSlug) return threadId;
	const normalized = rolloutSlug
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/_+$/g, "")
		.slice(0, 20);
	if (!normalized) return threadId;
	return `${threadId}-${normalized}`;
}

async function writeRollout(fx: SessionFixture, threadId: string): Promise<void> {
	const rows = [
		{ type: "session", id: threadId, cwd: fx.agentDir },
		{ type: "message", message: { role: "user", content: "summarize this rollout" } },
	];
	await fs.writeFile(
		path.join(fx.sessionDir, `${threadId}.jsonl`),
		`${rows.map(row => JSON.stringify(row)).join("\n")}\n`,
	);
}

function stage1Response(slug: string): ai.AssistantMessage {
	return createAssistantMessage(
		JSON.stringify({ rollout_summary: `Summary ${slug}`, rollout_slug: slug, raw_memory: `Raw ${slug}` }),
	);
}

function readGlobalJob(fx: SessionFixture): { status: string; last_error: string | null } | undefined {
	const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
	try {
		return db
			.prepare("SELECT status, last_error FROM jobs WHERE kind = 'memory_consolidate_global' AND job_key = ?")
			.get(`global:${fx.session.sessionManager.getCwd()}`) as
			| { status: string; last_error: string | null }
			| undefined;
	} finally {
		memoryStorage.closeMemoryDb(db);
	}
}

function createModelRegistry(model: Model): any {
	return {
		find: vi.fn(() => model),
		getAll: vi.fn(() => [model]),
		getApiKey: vi.fn(async () => "test-api-key"),
	};
}

async function createFixture(
	overrides?: Partial<Record<string, unknown>>,
	model = createModel(),
): Promise<SessionFixture> {
	const agentDir = await makeTempDir("memories-runtime-agent");
	const sessionDir = path.join(agentDir, "sessions");
	await fs.mkdir(sessionDir, { recursive: true });
	const sessionFile = path.join(sessionDir, "current-session.jsonl");
	await fs.writeFile(sessionFile, `${JSON.stringify({ type: "session", id: "current-thread", cwd: agentDir })}\n`);

	const settings = Settings.isolated({
		"memories.enabled": true,
		"memories.minRolloutIdleHours": 0,
		"memories.maxRolloutsPerStartup": 16,
		"memories.threadScanLimit": 64,
		"memories.phase2HeartbeatSeconds": 1,
		...(overrides ?? {}),
	});
	const modelRegistry = createModelRegistry(model);
	const refreshBaseSystemPrompt = vi.fn(async () => undefined);
	const session = {
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionDir: () => sessionDir,
			getSessionId: () => "current-thread",
			getCwd: () => agentDir,
		},
		settings,
		taskDepth: 0,
		model,
		modelRegistry,
		refreshBaseSystemPrompt,
	};

	return { agentDir, sessionDir, sessionFile, settings, session, modelRegistry, model };
}

const waitFor = (assertion: () => Promise<void> | void, timeoutMs = 3000): Promise<void> =>
	retryUntil(assertion, timeoutMs, { intervalMs: 20 });

describe("memories runtime", () => {
	let savedXdgData: string | undefined;
	let savedXdgState: string | undefined;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.restoreAllMocks();
		// Prevent getXdgDataPath/getXdgStatePath from resolving to real user data
		savedXdgData = process.env.XDG_DATA_HOME;
		savedXdgState = process.env.XDG_STATE_HOME;
		process.env.XDG_DATA_HOME = "/nonexistent-xdg-data";
		process.env.XDG_STATE_HOME = "/nonexistent-xdg-state";
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.env.XDG_DATA_HOME = savedXdgData;
		process.env.XDG_STATE_HOME = savedXdgState;
		for (const dir of createdDirs) {
			await fs.rm(dir, { recursive: true, force: true });
		}
		createdDirs.clear();
	});

	test("startup gating skips when disabled or subagent depth", async () => {
		const disabled = await createFixture({ "memories.enabled": false });
		const openSpy = vi.spyOn(memoryStorage, "openMemoryDb");
		startMemoryStartupTask({
			session: disabled.session,
			settings: disabled.settings,
			modelRegistry: disabled.modelRegistry,
			agentDir: disabled.agentDir,
			taskDepth: 0,
		});
		expect(openSpy).not.toHaveBeenCalled();

		const subagent = await createFixture({ "memories.enabled": true });
		startMemoryStartupTask({
			session: subagent.session,
			settings: subagent.settings,
			modelRegistry: subagent.modelRegistry,
			agentDir: subagent.agentDir,
			taskDepth: 1,
		});
		expect(openSpy).not.toHaveBeenCalled();
	});

	test("startup gating skips when DB is unavailable", async () => {
		const fx = await createFixture();
		vi.spyOn(memoryStorage, "openMemoryDb").mockImplementation(() => {
			throw new Error("db unavailable");
		});
		const stage1Spy = vi.spyOn(ai, "completeSimple");

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await Bun.sleep(50);
		expect(stage1Spy).not.toHaveBeenCalled();
	});

	test("runs phase1 to phase2 and writes consolidated outputs", async () => {
		const fx = await createFixture();
		const rolloutPath = path.join(fx.sessionDir, "thread-a.jsonl");
		const rolloutRows = [
			{ type: "session", id: "thread-a", cwd: fx.agentDir },
			{ type: "message", message: { role: "user", content: "summarize this rollout" } },
		];
		await fs.writeFile(rolloutPath, `${rolloutRows.map(row => JSON.stringify(row)).join("\n")}\n`);

		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			expect(options?.reasoning).toBeUndefined();
			return createAssistantMessage(
				completeSpy.mock.calls.length === 1
					? JSON.stringify({
							rollout_summary: "Rollout summary A",
							rollout_slug: "thread-a-rollout",
							raw_memory: "Raw memory A",
						})
					: JSON.stringify({
							memory_md: "# Memory\n\nConsolidated body",
							memory_summary: "Consolidated summary",
							skills: [{ name: "deploy-playbook", content: "# Deploy\nUse blue/green." }],
						}),
			);
		});

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await waitFor(async () => {
			expect((await fs.readFile(path.join(memoryRoot, "MEMORY.md"), "utf8")).trim()).toBe(
				"# Memory\n\nConsolidated body",
			);
			expect((await fs.readFile(path.join(memoryRoot, "memory_summary.md"), "utf8")).trim()).toBe(
				"Consolidated summary",
			);
			expect(
				(await fs.readFile(path.join(memoryRoot, "skills", "deploy-playbook", "SKILL.md"), "utf8")).trim(),
			).toBe("# Deploy\nUse blue/green.");
		});

		await waitFor(() => {
			expect(fx.session.refreshBaseSystemPrompt).toHaveBeenCalledTimes(1);
		});
		expect(completeSpy).toHaveBeenCalledTimes(2);
	});

	test("keeps supported reasoning efforts for thinking-capable memory models", async () => {
		const fx = await createFixture(undefined, createModel("reasoning-model", true));
		const rolloutPath = path.join(fx.sessionDir, "thread-reasoning.jsonl");
		await fs.writeFile(
			rolloutPath,
			`${JSON.stringify({ type: "session", id: "thread-reasoning", cwd: fx.agentDir })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "summarize this rollout" } })}\n`,
		);

		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({ rollout_summary: "Summary", rollout_slug: "reasoning", raw_memory: "Raw" }),
				),
			)
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({ memory_md: "# Memory\n\nMerged", memory_summary: "Summary", skills: [] }),
				),
			);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(() => expect(completeSpy).toHaveBeenCalledTimes(2));
		expect(completeSpy.mock.calls[0]?.[2]).toMatchObject({ reasoning: ai.Effort.Low });
		expect(completeSpy.mock.calls[1]?.[2]).toMatchObject({ reasoning: ai.Effort.Low });
	});

	test.each([
		{ maxTokens: 128_000, expected: 64_000 },
		{ maxTokens: 16_000, expected: 16_000 },
	])("phase2 response budget is the model limit capped at 64k on a large context (model $maxTokens)", async ({
		maxTokens,
		expected,
	}) => {
		const fx = await createFixture(
			undefined,
			createModel("budget-model", true, { maxTokens, contextWindow: 1_000_000 }),
		);
		const phase2 = await runPhase2(fx, "budget", consolidatedResponse());
		expect(phase2.options?.maxTokens).toBe(expected);
	});

	test("phase2 leaves the response budget to the provider default when no limit is known", async () => {
		const fx = await createFixture(undefined, createModel("unknown-model", false, { contextWindow: undefined }));
		const phase2 = await runPhase2(fx, "unknown", consolidatedResponse());
		expect(phase2.options?.maxTokens).toBeUndefined();
	});

	test("phase2 keeps input + response inside a context window shared with the output limit", async () => {
		// groq/mistral-saba-24b shape: maxTokens === contextWindow.
		const fx = await createFixture(
			undefined,
			createModel("small-model", false, { maxTokens: 32_768, contextWindow: 32_768 }),
		);
		const phase2 = await runPhase2(fx, "small", consolidatedResponse());
		const maxTokens = phase2.options?.maxTokens ?? 0;
		expect(estimateTextTokensHeuristic(phase2.input) + maxTokens).toBeLessThanOrEqual(32_768);
		expect(maxTokens).toBeGreaterThan(8_192);
	});

	test.each([
		{ mode: "effort" as const, thinkingReserve: 0 },
		{ mode: "budget" as const, thinkingReserve: ai.ANTHROPIC_THINKING[ai.Effort.Low] },
	])("phase2 shrinks oversized inputs to fit a small context window ($mode thinking)", async ({
		mode,
		thinkingReserve,
	}) => {
		const model = createModel("small-reasoning-model", true, { maxTokens: 32_768, contextWindow: 32_768 });
		model.thinking = { mode, minLevel: ai.Effort.Low, maxLevel: ai.Effort.High };
		const fx = await createFixture(undefined, model);
		const phase2 = await runPhase2(fx, "oversized", consolidatedResponse(), "x".repeat(200_000));

		const maxTokens = phase2.options?.maxTokens ?? 0;
		expect(phase2.input).toContain("...[truncated]...");
		expect(estimateTextTokensHeuristic(phase2.input) + maxTokens + thinkingReserve).toBeLessThanOrEqual(32_768);
		expect(maxTokens).toBeGreaterThanOrEqual(8_192);
	});

	test("phase2 reports a reasoning-only response as empty text instead of a JSON parse failure", async () => {
		const fx = await createFixture(
			undefined,
			createModel("thinking-only-model", true, { maxTokens: 128_000, contextWindow: 1_000_000 }),
		);
		const thinkingOnly = createAssistantMessage("");
		thinkingOnly.content = [{ type: "thinking", thinking: "planning the rewrite" }];
		thinkingOnly.usage.output = 1_200;
		await runPhase2(fx, "thinking-only", thinkingOnly);

		await waitFor(() => {
			expect(readGlobalJob(fx)?.last_error).toBe(
				"Error: phase2 returned no text (stopReason=stop, 1200 output tokens, 1 thinking blocks)",
			);
		});
	});

	test("phase2 reports a length-truncated response as truncation and keeps prior memory", async () => {
		const fx = await createFixture(
			undefined,
			createModel("truncating-model", true, { maxTokens: 128_000, contextWindow: 1_000_000 }),
		);
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "MEMORY.md"), "prior memory");
		await writeRollout(fx, "thread-truncated");

		const truncated = createAssistantMessage('{"memory_md": "# Memory\\n\\nhalf-writ');
		truncated.stopReason = "length";
		truncated.usage.output = 64_000;
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(stage1Response("truncated"))
			.mockResolvedValueOnce(truncated);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(() => {
			const job = readGlobalJob(fx);
			expect(job?.status).toBe("error");
			expect(job?.last_error).toBe(
				"Error: phase2 output truncated at the max output token limit (64000 output tokens)",
			);
		});
		expect(await fs.readFile(path.join(memoryRoot, "MEMORY.md"), "utf8")).toBe("prior memory");
	});

	test("falls back to the most recently used model instead of registry order when no role or session model is set", async () => {
		const fx = await createFixture();
		const retiredModel = createModel("retired-model");
		const mruModel = createModel("mru-model");
		fx.session.model = undefined;
		fx.modelRegistry.getAll = vi.fn(() => [retiredModel, mruModel]);
		vi.spyOn(fx.settings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => ["openai/mru-model"],
		} as any);

		const rolloutPath = path.join(fx.sessionDir, "thread-mru.jsonl");
		const rolloutRows = [
			{ type: "session", id: "thread-mru", cwd: fx.agentDir },
			{ type: "message", message: { role: "user", content: "summarize this rollout" } },
		];
		await fs.writeFile(rolloutPath, `${rolloutRows.map(row => JSON.stringify(row)).join("\n")}\n`);

		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						rollout_summary: "Rollout summary MRU",
						rollout_slug: "thread-mru-rollout",
						raw_memory: "Raw memory MRU",
					}),
				),
			)
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						memory_md: "# Memory\n\nMRU body",
						memory_summary: "MRU summary",
						skills: [],
					}),
				),
			);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(() => {
			expect(completeSpy).toHaveBeenCalled();
		});
		const usedModel = completeSpy.mock.calls[0]?.[0] as Model;
		expect(usedModel.id).toBe("mru-model");
	});

	test("uses the session-effective default role before shared Settings and session.model", async () => {
		const sharedDefault = createModel("shared-default");
		const sessionDefault = createModel("session-default");
		const fx = await createFixture(undefined, sharedDefault);
		fx.settings.set("modelRoles", { default: "openai/shared-default" });
		fx.session.model = sessionDefault;
		fx.session.getEffectiveModelRole = (role: string) => (role === "default" ? "openai/session-default" : undefined);
		const allModels = [sharedDefault, sessionDefault];
		fx.modelRegistry.getAll = vi.fn(() => allModels);
		fx.modelRegistry.find = vi.fn((provider: string, id: string) =>
			allModels.find(model => model.provider === provider && model.id === id),
		);
		await writeRollout(fx, "thread-session-default");
		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(stage1Response("session-default"))
			.mockResolvedValueOnce(consolidatedResponse());

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(() => expect(completeSpy).toHaveBeenCalledTimes(2));
		expect(completeSpy.mock.calls.map(call => (call[0] as Model).id)).toEqual(["session-default", "session-default"]);
		expect(fx.settings.getModelRole("default")).toBe("openai/shared-default");
	});

	test("local backend enqueue starts maintenance immediately for the explicit local selector", async () => {
		const fx = await createFixture({ "memory.backend": "local", "memories.enabled": false });
		const rolloutPath = path.join(fx.sessionDir, "thread-local.jsonl");
		const rolloutRows = [
			{ type: "session", id: "thread-local", cwd: fx.agentDir },
			{ type: "message", message: { role: "user", content: "persist this local memory" } },
		];
		await fs.writeFile(rolloutPath, `${rolloutRows.map(row => JSON.stringify(row)).join("\n")}\n`);

		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						rollout_summary: "Local backend rollout summary",
						rollout_slug: "local-memory",
						raw_memory: "Local backend raw memory",
					}),
				),
			)
			.mockResolvedValueOnce(
				createAssistantMessage(
					JSON.stringify({
						memory_md: "# Memory\n\nLocal backend persisted body",
						memory_summary: "Local backend persisted summary",
						skills: [],
					}),
				),
			);

		await localBackend.enqueue(fx.agentDir, fx.session.sessionManager.getCwd(), fx.session);

		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		expect(fx.settings.getCwd()).not.toBe(fx.session.sessionManager.getCwd());
		await waitFor(async () => {
			expect((await fs.readFile(path.join(memoryRoot, "memory_summary.md"), "utf8")).trim()).toBe(
				"Local backend persisted summary",
			);
			const payload = await localBackend.buildDeveloperInstructions(fx.agentDir, fx.settings, fx.session);
			expect(payload).toContain("Local backend persisted summary");
			expect(payload).not.toContain("memory://");
			expect(payload).not.toContain(memoryRoot);
		});

		expect(ai.completeSimple).toHaveBeenCalledTimes(2);
		await waitFor(() => {
			expect(fx.session.refreshBaseSystemPrompt).toHaveBeenCalledTimes(1);
		});
	});

	test("local backend enqueue keeps subagent sessions from starting local maintenance", async () => {
		const fx = await createFixture({ "memory.backend": "local" });
		fx.session.taskDepth = 1;
		const completeSimpleSpy = vi.spyOn(ai, "completeSimple");

		await localBackend.enqueue(fx.agentDir, fx.session.sessionManager.getCwd(), fx.session);
		await Bun.sleep(50);

		expect(completeSimpleSpy).not.toHaveBeenCalled();
		expect(fx.session.refreshBaseSystemPrompt).not.toHaveBeenCalled();
	});

	test("phase2 sync prunes stale summaries and preserves raw memory ordering", async () => {
		const fx = await createFixture();
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			createAssistantMessage(
				JSON.stringify({
					memory_md: "# Memory\n\nMerged",
					memory_summary: "Merged summary",
					skills: [{ name: "ops", content: "# Ops\nRunbook" }],
				}),
			),
		);

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.upsertThreads(db, [
			{
				id: "thread-a",
				updatedAt: 100,
				rolloutPath: "/tmp/a.jsonl",
				cwd: fx.session.sessionManager.getCwd(),
				sourceKind: "cli",
			},
			{
				id: "thread-b",
				updatedAt: 200,
				rolloutPath: "/tmp/b.jsonl",
				cwd: fx.session.sessionManager.getCwd(),
				sourceKind: "cli",
			},
		]);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-a", 100, "raw-a", "summary-a", "alpha", 100);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-b", 200, "raw-b", "summary-b", "beta", 200);
		memoryStorage.enqueueGlobalWatermark(db, 200, fx.session.sessionManager.getCwd(), {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(path.join(memoryRoot, "rollout_summaries"), { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "rollout_summaries", "old.md"), "stale");

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(async () => {
			const files = await fs.readdir(path.join(memoryRoot, "rollout_summaries"));
			expect(files.includes("old.md")).toBe(false);
			expect(files).toEqual(expect.arrayContaining(["thread-a-alpha.md", "thread-b-beta.md"]));
			const raw = await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8");
			expect(raw.indexOf("## thread-b")).toBeLessThan(raw.indexOf("## thread-a"));
		});
	});

	test("phase2 rollout summary thread id cannot write outside summaries", async () => {
		const fx = await createFixture();
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		const summariesDir = path.join(memoryRoot, "rollout_summaries");
		const outsideDir = path.join(fx.agentDir, "outside-sink");
		await fs.mkdir(outsideDir, { recursive: true });
		const sentinel = path.join(outsideDir, "do-not-delete.md");
		await fs.writeFile(sentinel, "keep");
		const threadId = path.relative(summariesDir, path.join(outsideDir, "evil"));
		expect(threadId.includes("..")).toBe(true);
		expect(path.isAbsolute(threadId)).toBe(false);

		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			createAssistantMessage(
				JSON.stringify({
					memory_md: "# Memory\n\nMerged",
					memory_summary: "Merged summary",
					skills: [{ name: "ops", content: "# Ops\nRunbook" }],
				}),
			),
		);
		await seedPhase2Thread(fx, threadId, null, "escaped-summary");
		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(async () => {
			const raw = await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8");
			expect(raw).toContain("escaped-summary");
		});
		expect(await Bun.file(path.join(outsideDir, "evil.md")).exists()).toBe(false);
		expect(await fs.readFile(sentinel, "utf8")).toBe("keep");
		const written = await fs.readdir(summariesDir).catch(() => [] as string[]);
		expect(written.every(name => !name.includes("/") && !name.includes("\\"))).toBe(true);
	});

	test("phase2 still allows a plain thread id rollout summary", async () => {
		const fx = await createFixture();
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		const summariesDir = path.join(memoryRoot, "rollout_summaries");
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			createAssistantMessage(
				JSON.stringify({
					memory_md: "# Memory\n\nMerged",
					memory_summary: "Merged summary",
					skills: [{ name: "ops", content: "# Ops\nRunbook" }],
				}),
			),
		);
		await seedPhase2Thread(fx, "thread-ok", null, "plain-summary");
		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(async () => {
			const text = await fs.readFile(path.join(summariesDir, "thread-ok.md"), "utf8");
			expect(text).toContain("thread_id: thread-ok");
			expect(text).toContain("plain-summary");
		});
	});

	test.skipIf(path.sep === "\\")(
		"phase2 prunes an existing in-directory summary name that contains a backslash",
		async () => {
			const fx = await createFixture();
			const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
			const summariesDir = path.join(memoryRoot, "rollout_summaries");
			await fs.mkdir(summariesDir, { recursive: true });
			const backslashName = "stale\\name.md";
			await fs.writeFile(path.join(summariesDir, backslashName), "stale-backslash");
			await fs.writeFile(path.join(summariesDir, "old.md"), "stale-plain");
			vi.spyOn(ai, "completeSimple").mockResolvedValue(
				createAssistantMessage(
					JSON.stringify({
						memory_md: "# Memory\n\nMerged",
						memory_summary: "Merged summary",
						skills: [{ name: "ops", content: "# Ops\nRunbook" }],
					}),
				),
			);
			await seedPhase2Thread(fx, "thread-ok", null, "plain-summary");
			startMemoryStartupTask({
				session: fx.session,
				settings: fx.settings,
				modelRegistry: fx.modelRegistry,
				agentDir: fx.agentDir,
				taskDepth: 0,
			});

			await waitFor(async () => {
				const raw = await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8");
				expect(raw).toContain("plain-summary");
				const names = await fs.readdir(summariesDir);
				expect(names.includes("thread-ok.md")).toBe(true);
				expect(names.includes("old.md")).toBe(false);
				expect(names.includes(backslashName)).toBe(false);
			});
		},
	);

	test("property: rollout summary filename containment seed 468", async () => {
		const memories = await import("@gajae-code/coding-agent/memories");
		const destination = (
			memories as {
				rolloutSummaryDestinationForTesting?: (
					summariesDir: string,
					threadId: string,
					rolloutSlug: string | null,
				) => string | undefined;
			}
		).rolloutSummaryDestinationForTesting;
		if (typeof destination !== "function") {
			throw new Error("rollout summary destination seam missing");
		}
		const summariesDir = path.join(path.sep, "rollout-summaries-root");
		const root = path.resolve(summariesDir);
		const fixed: Array<[string, string | null]> = [
			["../../../../outside/evil", null],
			["../outside/evil", "Hello"],
			["/outside/evil", null],
			["foo/bar", null],
			["foo\\bar", null],
			["a\0b", null],
			["..\\outside\\evil", "slug"],
			["thread/../../outside", null],
		];
		const assertContained = (threadId: string, rolloutSlug: string | null): void => {
			const target = destination(summariesDir, threadId, rolloutSlug);
			const again = destination(summariesDir, threadId, rolloutSlug);
			const stem = legacyRolloutStem(threadId, rolloutSlug);
			const filename = `${stem}.md`;
			const safe =
				!filename.includes("/") &&
				!filename.includes("\\") &&
				!filename.includes("\0") &&
				filename !== "." &&
				filename !== ".." &&
				path.basename(filename) === filename;
			expect(target).toBe(again);
			if (!safe) {
				expect(target).toBeUndefined();
				return;
			}
			const expected = path.resolve(root, filename);
			expect(target).toBe(expected);
			expect(path.basename(expected)).toBe(filename);
			const relative = path.relative(root, expected);
			expect(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)).toBe(false);
			expect(relative).toBe(filename);
		};
		expect(fixed.length).toBe(8);
		for (const [threadId, rolloutSlug] of fixed) assertContained(threadId, rolloutSlug);
		fc.assert(
			fc.property(
				fc.string({ maxLength: 32 }),
				fc.option(fc.string({ maxLength: 24 }), { nil: null }),
				(threadId, rolloutSlug) => {
					assertContained(threadId, rolloutSlug);
				},
			),
			{ seed: 468, numRuns: 64 },
		);
	});

	test("phase2 empty-input cleanup removes consolidated files and skills dir", async () => {
		const fx = await createFixture();
		const memoryRoot = getMemoryRoot(fx.agentDir, fx.session.sessionManager.getCwd());
		await fs.mkdir(path.join(memoryRoot, "skills", "legacy"), { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "MEMORY.md"), "legacy memory");
		await fs.writeFile(path.join(memoryRoot, "memory_summary.md"), "legacy summary");
		await fs.writeFile(path.join(memoryRoot, "skills", "legacy", "SKILL.md"), "legacy skill");

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.enqueueGlobalWatermark(db, 300, fx.session.sessionManager.getCwd(), {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		startMemoryStartupTask({
			session: fx.session,
			settings: fx.settings,
			modelRegistry: fx.modelRegistry,
			agentDir: fx.agentDir,
			taskDepth: 0,
		});

		await waitFor(async () => {
			expect(await Bun.file(path.join(memoryRoot, "MEMORY.md")).exists()).toBe(false);
			expect(await Bun.file(path.join(memoryRoot, "memory_summary.md")).exists()).toBe(false);
			expect(await Bun.file(path.join(memoryRoot, "skills")).exists()).toBe(false);
			expect((await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8")).trim()).toBe(
				"# Raw Memories\n\nNo raw memories yet.",
			);
		});
	});
});

describe("buildMemoryToolDeveloperInstructions", () => {
	let savedXdgData: string | undefined;
	let savedXdgState: string | undefined;

	beforeEach(() => {
		savedXdgData = process.env.XDG_DATA_HOME;
		savedXdgState = process.env.XDG_STATE_HOME;
		process.env.XDG_DATA_HOME = "/nonexistent-xdg-data";
		process.env.XDG_STATE_HOME = "/nonexistent-xdg-state";
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		process.env.XDG_DATA_HOME = savedXdgData;
		process.env.XDG_STATE_HOME = savedXdgState;
		for (const dir of createdDirs) {
			await fs.rm(dir, { recursive: true, force: true });
		}
		createdDirs.clear();
	});

	test("returns undefined when local memory is disabled", async () => {
		const agentDir = await makeTempDir("memories-runtime-instructions");
		const settings = Settings.isolated({ "memory.backend": "off" });

		expect(await buildMemoryToolDeveloperInstructions(agentDir, settings)).toBeUndefined();
	});

	test("renders unconfirmed guidance for missing or empty local summaries", async () => {
		const agentDir = await makeTempDir("memories-runtime-instructions");
		const settings = Settings.isolated({ "memory.backend": "local" });

		const missingPayload = await buildMemoryToolDeveloperInstructions(agentDir, settings);
		expect(missingPayload).toBeDefined();
		expect(missingPayload).toContain("no confirmed memory payload");
		expect(missingPayload).toContain("Do not claim");
		expect(missingPayload).not.toContain("memory://");
		expect(missingPayload).not.toContain(agentDir);

		const memoryRoot = getMemoryRoot(agentDir, settings.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(path.join(memoryRoot, "memory_summary.md"), "   \n\t\n");
		const emptyPayload = await buildMemoryToolDeveloperInstructions(agentDir, settings);
		expect(emptyPayload).toBeDefined();
		expect(emptyPayload).toContain("durable memory is not confirmed");
		expect(emptyPayload).not.toContain(memoryRoot);
	});

	test("renders payload with truncation for non-empty summary", async () => {
		const agentDir = await makeTempDir("memories-runtime-instructions");
		const settings = Settings.isolated({
			"memory.backend": "local",
			"memories.summaryInjectionTokenLimit": 8,
		});
		const memoryRoot = getMemoryRoot(agentDir, settings.getCwd());
		await fs.mkdir(memoryRoot, { recursive: true });
		await fs.writeFile(
			path.join(memoryRoot, "memory_summary.md"),
			`${"A".repeat(120)}\n${"B".repeat(120)}\n${"C".repeat(120)}`,
		);

		const payload = await buildMemoryToolDeveloperInstructions(agentDir, settings);
		expect(payload).toBeDefined();
		expect(payload).not.toContain("memory://");
		expect(payload).not.toContain(memoryRoot);
		expect(payload).toContain("...[truncated]...");
	});
});
