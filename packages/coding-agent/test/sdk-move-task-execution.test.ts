import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEvent } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai";
import { type Context, registerCustomApi, unregisterCustomApis } from "@gajae-code/ai/core";
import { createMockModel, type MockCall, type MockResponse } from "@gajae-code/ai/providers/mock";
import { getAgentDir, logger, setAgentDir } from "@gajae-code/utils";
import { AsyncJobManager } from "../src/async";
import { asyncJobEndpointId } from "../src/async/endpoint-id";
import { formatAsyncResultForFollowUp } from "../src/async/result-formatting";
import { kNoAuth, ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { sessionRuntimeDir } from "../src/gjc-runtime/session-layout";
import * as sdkModule from "../src/sdk";
import { type CreateAgentSessionResult, createAgentSession } from "../src/sdk";
import { getSessionClientControls } from "../src/sdk/session-client-controls";
import type { AgentSession, AgentSessionEvent } from "../src/session/agent-session";
import { ArtifactManager } from "../src/session/artifacts";
import { AuthStorage } from "../src/session/auth-storage";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "../src/session/internal/managed-session-storage";
import {
	type SessionArtifactPublication,
	SessionManager,
	SessionManagerTestHooks,
} from "../src/session/session-manager";
import * as executorModule from "../src/task/executor";
import {
	createManagedTaskPersistence,
	type ExecutorOptions,
	ManagedTaskPersistence,
	runSubprocess,
} from "../src/task/executor";
import {
	type AgentDefinition,
	type SingleResult,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	type TaskParams,
} from "../src/task/types";
import { makeAssistantMessage } from "./session-manager/helpers";
import "../src/tools/review";
import { EventBus } from "../src/utils/event-bus";
import { PathContainmentTestHooks } from "../src/utils/path-containment";

async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.access(target);
		return true;
	} catch {
		return false;
	}
}

const PROVIDER = "sdk-task-move-fixture";
const MODEL_ID = "task-move-child";
const SOURCE_ID = "sdk-task-move-execution-test";
const LABELS = ["A-first", "A-queued", "B-new", "A-pause"] as const;
type TaskLabel = (typeof LABELS)[number];

function bashCall(label: string): MockResponse {
	return {
		content: [
			{
				type: "toolCall",
				id: `${label}-bash`,
				name: "bash",
				arguments: {
					command: `cat sentinel.txt > ${label}.out; pwd > ${label}.cwd`,
					timeout: 15,
				},
			},
		],
		stopReason: "toolUse",
	};
}

function yieldCall(label: string): MockResponse {
	return {
		content: [
			{
				type: "toolCall",
				id: `${label}-yield`,
				name: "yield",
				arguments: { result: { data: { completed: true, task: label } } },
			},
		],
		stopReason: "toolUse",
	};
}

function stopReply(text: string): MockResponse {
	return { content: [text], stopReason: "stop" };
}

async function waitForFile(filePath: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			await fs.stat(filePath);
			return;
		} catch {
			await Bun.sleep(10);
		}
	}
	throw new Error(`Timed out waiting for ${filePath}`);
}

async function countFilesContaining(dir: string, needle: string): Promise<number> {
	let count = 0;
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const entryPath = path.join(dir, entry.name);
		if (entry.isDirectory()) count += await countFilesContaining(entryPath, needle);
		else if (entry.isFile()) {
			const contents = await fs.readFile(entryPath).catch(() => undefined);
			if (contents?.includes(needle)) count += 1;
		}
	}
	return count;
}

async function countArtifactFilesContaining(dir: string, needle: string): Promise<number> {
	let count = 0;
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const entryPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === ".gjc-recovery" || entry.name === ".staging") continue;
			count += await countArtifactFilesContaining(entryPath, needle);
		} else if (entry.isFile() && !entry.name.endsWith(".jsonl")) {
			const contents = await fs.readFile(entryPath).catch(() => undefined);
			if (contents?.includes(needle)) count += 1;
		}
	}
	return count;
}

async function countFilesNamed(dir: string, name: string): Promise<number> {
	let count = 0;
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const entryPath = path.join(dir, entry.name);
		if (entry.isDirectory()) count += await countFilesNamed(entryPath, name);
		else if (entry.isFile() && entry.name === name) count += 1;
	}
	return count;
}

async function countFilesEndingWith(dir: string, suffix: string): Promise<number> {
	let count = 0;
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		const entryPath = path.join(dir, entry.name);
		if (entry.isDirectory()) count += await countFilesEndingWith(entryPath, suffix);
		else if (entry.isFile() && entry.name.endsWith(suffix)) count += 1;
	}
	return count;
}

function assignmentLabel(context: Context): TaskLabel | undefined {
	for (const message of context.messages.toReversed()) {
		if (message.role !== "user") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter(block => block.type === "text")
						.map(block => block.text)
						.join("\n");
		const label = LABELS.find(candidate => text.includes(`${candidate}: use bash to read sentinel.txt`));
		if (label) return label;
	}
	return undefined;
}

function task(label: TaskLabel) {
	return {
		id: label,
		description: label,
		assignment: `${label}: use bash to read sentinel.txt in the current working directory, then report its contents.`,
	};
}

function contextContainsMarker(context: Context, marker: string): boolean {
	for (const message of context.messages.toReversed()) {
		if (message.role !== "user") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content
						.filter(block => block.type === "text")
						.map(block => block.text)
						.join("\n");
		if (text.includes(marker)) return true;
	}
	return false;
}

interface Harness {
	root: string;
	cwdA: string;
	cwdB: string;
	session: AgentSession;
	eventBus: EventBus;
	manager: AsyncJobManager;
	modelRegistry: ModelRegistry;
	authStorage: AuthStorage;
	calls: MockCall[];
	updates: unknown[];
	createChild(options: {
		cwd: string;
		storage: "managed" | "explicit";
		agentId: string;
		providerSessionId?: string;
		sessionDir?: string;
		forkContext?: boolean;
	}): Promise<AgentSession>;
	dispose(): Promise<void>;
}

async function createHarness(
	handler: (context: Context) => Promise<MockResponse>,
	storage: "managed" | "explicit" = "managed",
	providerSessionId?: string,
	options?: { forkContext?: boolean; autorouting?: boolean },
): Promise<Harness> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-task-move-execution-"));
	const cwdA = path.join(root, "workspace-a");
	const cwdB = path.join(cwdA, "workspace-b");
	const provider = `${PROVIDER}-${path.basename(root).toLowerCase()}`;
	const sourceId = `${SOURCE_ID}:${path.basename(root)}`;
	const api = `${SOURCE_ID}-${path.basename(root)}`;
	await fs.mkdir(cwdB, { recursive: true });
	await Promise.all([
		Bun.write(path.join(cwdA, "sentinel.txt"), "sentinel-A\n"),
		Bun.write(path.join(cwdB, "sentinel.txt"), "sentinel-B\n"),
	]);

	const settings = Settings.isolated({
		"async.enabled": true,
		"task.maxConcurrency": 1,
		"task.enableLsp": false,
		"task.agentModelOverrides": { executor: `${provider}/${MODEL_ID}`, critic: `${provider}/${MODEL_ID}` },
		...(options?.autorouting
			? {
					"task.autorouting.enabled": true,
					"task.autorouting.tiers": { fast: [`${provider}/${MODEL_ID}`] },
				}
			: {}),
		...(options?.forkContext ? { "task.forkContext.enabled": true } : {}),
		"bash.autoBackground.enabled": false,
		"bashInterceptor.enabled": false,
		"compaction.enabled": false,
		"retry.enabled": false,
	});
	const authStorage = await AuthStorage.create(path.join(root, "testauth.db"));
	authStorage.setRuntimeApiKey(provider, "test-only-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"), settings);
	const mock = createMockModel({ id: MODEL_ID, provider, handler });
	Object.defineProperty(mock.model, "api", { value: api });
	registerCustomApi(api, mock.stream, sourceId);
	modelRegistry.registerProvider(provider, {
		api,
		apiKey: "test-only-key",
		baseUrl: "https://sdk-task-move.invalid/v1",
		models: [
			{
				id: MODEL_ID,
				name: MODEL_ID,
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32_768,
				maxTokens: 4_096,
			},
		],
	});
	const model = modelRegistry.find(provider, MODEL_ID);
	if (!model) throw new Error("Expected the isolated SDK Task test model");

	let session: Harness["session"] | undefined;
	let eventBus: EventBus | undefined;
	const children: AgentSession[] = [];
	try {
		const sessionManager = SessionManager.create(
			cwdA,
			storage === "managed"
				? SessionManager.managedDestination(cwdA, root)
				: SessionManager.explicitDestination(path.join(root, "sessions")),
		);
		sessionManager.appendMessage({ role: "user", content: "session move execution fixture", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
		({ session, eventBus } = await createAgentSession({
			cwd: cwdA,
			agentDir: root,
			authStorage,
			modelRegistry,
			model,
			settings,
			sessionManager,
			...(providerSessionId ? { providerSessionId } : {}),
			disableExtensionDiscovery: true,
			skills: [],
			rules: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableMcpAutoload: false,
			enableLsp: false,
			skipPythonPreflight: true,
			deferOptionalModelRefresh: true,
			toolNames: ["task", "move_session", "read", "write"],
		}));
		if (
			!modelRegistry.getAvailable().some(candidate => candidate.provider === provider && candidate.id === MODEL_ID)
		) {
			throw new Error(
				`Fixture model unavailable after SDK construction: catalog=${modelRegistry.getAll().some(candidate => candidate.provider === provider)}, auth=${authStorage.hasAuth(provider)}`,
			);
		}
		const manager = AsyncJobManager.forEndpoint(
			asyncJobEndpointId(
				providerSessionId,
				session.sessionManager.getSessionId(),
				session.sessionManager.getSessionFile(),
			),
		);
		if (!manager) throw new Error("Expected the SDK-owned AsyncJobManager for this session endpoint");
		if (!eventBus) throw new Error("Expected the SDK event bus");
		return {
			root,
			cwdA,
			cwdB,
			session,
			eventBus,
			manager,
			modelRegistry,
			authStorage,
			calls: mock.calls,
			updates: [],
			createChild: async options => {
				await fs.mkdir(options.cwd, { recursive: true });
				const childManager = SessionManager.create(
					options.cwd,
					options.storage === "managed"
						? SessionManager.managedDestination(options.cwd, root)
						: SessionManager.explicitDestination(
								options.sessionDir ?? path.join(root, `child-sessions-${options.agentId}-${children.length}`),
							),
				);
				childManager.appendMessage({
					role: "user",
					content: `child session fixture ${options.agentId}`,
					timestamp: Date.now(),
				});
				await childManager.ensureOnDisk();
				const { session: child } = await createAgentSession({
					cwd: options.cwd,
					agentDir: root,
					authStorage,
					modelRegistry,
					model,
					settings: Settings.isolated({
						"async.enabled": true,
						"task.maxConcurrency": 1,
						"task.enableLsp": false,
						"task.agentModelOverrides": {
							executor: `${provider}/${MODEL_ID}`,
							critic: `${provider}/${MODEL_ID}`,
						},
						...(options.forkContext ? { "task.forkContext.enabled": true } : {}),
						"bash.autoBackground.enabled": false,
						"bashInterceptor.enabled": false,
						"compaction.enabled": false,
						"retry.enabled": false,
					}),
					sessionManager: childManager,
					providerSessionId: options.providerSessionId ?? `child-provider-${options.agentId}`,
					parentTaskPrefix: "0-Parent",
					inheritedAsyncJobManager: manager,
					agentId: options.agentId,
					disableExtensionDiscovery: true,
					skills: [],
					rules: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableMcpAutoload: false,
					enableLsp: false,
					skipPythonPreflight: true,
					deferOptionalModelRefresh: true,
					toolNames: ["task", "move_session", "read"],
				});
				children.push(child);
				return child;
			},
			dispose: async () => {
				for (const child of children.splice(0).reverse()) await child.dispose();
				await session?.dispose();
				unregisterCustomApis(sourceId);
				await modelRegistry.dispose();
				authStorage.close();
				await fs.rm(root, { recursive: true, force: true });
			},
		};
	} catch (error) {
		await session?.dispose();
		unregisterCustomApis(sourceId);
		await modelRegistry.dispose();
		authStorage.close();
		await fs.rm(root, { recursive: true, force: true });
		throw error;
	}
}

async function enableColdRetirement(session: AgentSession) {
	const { sessionManager } = session;
	for (let index = 0; index < 4; index++)
		sessionManager.appendMessage({ role: "user", content: `cold prefix ${index}`, timestamp: index + 1 });
	const firstKept = sessionManager.appendMessage({ role: "user", content: "retained fork tail", timestamp: 5 });
	sessionManager.appendCompaction("cold prefix summary", undefined, firstKept, 64);
	await sessionManager.ensureOnDisk();
	await sessionManager.flush();
	session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
	session.settings.set("sessionMemory.mode", "enabled");
	expect(sessionManager.getSessionMemoryStats().coldRetirementActive).toBe(true);
	expect(sessionManager.getSessionMemoryStats().coldEntriesRetired).toBeGreaterThan(0);
}

async function admit(harness: Harness, callId: string, tasks: TaskParams["tasks"], agent = "executor") {
	const tool = harness.session.getToolForExecution("task");
	if (!tool) throw new Error("Expected a guarded public SDK Task tool");
	const result = await tool.execute(callId, { agent, tasks }, undefined, update =>
		harness.updates.push(update.details),
	);
	if (!result.details?.async?.jobId) throw new Error("Expected Task admission to create an async job");
	return result.details.async.jobId;
}

async function admitFrom(session: AgentSession, callId: string, tasks: TaskParams["tasks"]) {
	const tool = session.getToolForExecution("task");
	if (!tool) throw new Error("Expected a guarded public SDK Task tool");
	const result = await tool.execute(callId, { agent: "executor", tasks });
	if (!result.details?.async?.jobId) throw new Error("Expected Task admission to create an async job");
	return result.details.async.jobId;
}

async function awaitExecutionBoundary(harness: Harness, jobId: string, boundary: Promise<void>): Promise<void> {
	const job = harness.manager.getJob(jobId);
	if (!job) throw new Error("Expected the admitted job");
	await Promise.race([
		boundary,
		job.promise.then(() => {
			throw new Error(
				`Task finished before the expected execution boundary: ${JSON.stringify(harness.manager.getJob(jobId))}`,
			);
		}),
	]);
}

function recordFor(manager: AsyncJobManager, label: TaskLabel) {
	return manager.getSubagentRecords().find(record => record.subagentId.endsWith(label));
}

const REVIEW_FINDINGS_FAILURE = "Review findings artifact publication failed.";
const reviewEvidenceAgent: AgentDefinition = {
	name: "architect",
	description: "test reviewer",
	systemPrompt: "test",
	tools: ["report_finding", "yield"],
	source: "bundled",
};
const reviewEvidenceModelRegistry = {
	refresh: async () => {},
	getAvailable: () => [],
	getApiKey: async () => kNoAuth,
} as unknown as ModelRegistry;

interface ReviewEvidenceFinding {
	title: string;
	body: string;
	priority: "P1";
	confidence: number;
	file_path: string;
	line_start: number;
	line_end: number;
}

function reviewEvidenceFinding(marker: string): ReviewEvidenceFinding {
	return {
		title: "[P1] Dispatch evidence review finding",
		body: marker,
		priority: "P1",
		confidence: 0.92,
		file_path: "src/task/executor.ts",
		line_start: 10,
		line_end: 12,
	};
}

function reviewEvidenceCompletion() {
	return {
		overall_correctness: "incorrect" as const,
		explanation: "Found review defects",
		confidence: 0.95,
	};
}

function reviewEvidenceOutputSchema() {
	return {
		properties: {
			overall_correctness: { enum: ["correct", "incorrect"] },
			explanation: { type: "string" },
			confidence: { type: "float64" },
		},
	};
}

function reviewEvidenceMessage(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "review completed" }],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function createReviewEvidenceSession(
	findings: ReviewEvidenceFinding[],
	options: { onDispose?: () => void; disposeRelease?: Promise<void> } = {},
): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const message = reviewEvidenceMessage();
	const emit = (event: AgentEvent) => {
		for (const listener of listeners) listener(event);
	};
	return {
		state: { messages: [] },
		agent: { state: { systemPrompt: ["test"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["report_finding", "yield"],
		setActiveToolsByName: async () => {},
		setConfiguredModelChain: () => {},
		getConfiguredModelChain: () => undefined,
		seedDefaultFallbackResolution: () => {},
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.push(listener);
			return () => {
				const index = listeners.indexOf(listener);
				if (index >= 0) listeners.splice(index, 1);
			};
		},
		prompt: async () => {
			emit({ type: "message_end", message });
			for (const [index, details] of findings.entries()) {
				emit({
					type: "tool_execution_end",
					toolCallId: `finding-${index}`,
					toolName: "report_finding",
					result: { content: [{ type: "text", text: "Finding recorded" }], details },
					isError: false,
				});
			}
			emit({
				type: "tool_execution_end",
				toolCallId: "yield-call",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted" }],
					details: { status: "success" as const, data: reviewEvidenceCompletion() },
				},
				isError: false,
			});
			emit({ type: "agent_end", messages: [message], stopReason: "completed" });
		},
		waitForIdle: async () => {},
		getLastAssistantMessage: () => message,
		abort: async () => {},
		dispose: async () => {
			options.onDispose?.();
			if (options.disposeRelease) await options.disposeRelease;
		},
	} as unknown as AgentSession;
}

function reviewEvidenceSessionResult(session: AgentSession) {
	return {
		session,
		extensionsResult: {},
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	} as unknown as CreateAgentSessionResult;
}

function reviewEvidenceBaseOptions(id: string, root: string, index = 0): ExecutorOptions {
	return {
		cwd: root,
		agent: reviewEvidenceAgent,
		task: "review fixture",
		index,
		id,
		subagentId: id,
		artifactsDir: path.join(root, "artifacts"),
		settings: Settings.isolated(),
		modelRegistry: reviewEvidenceModelRegistry,
		enableLsp: false,
		outputSchema: reviewEvidenceOutputSchema(),
	};
}

async function drainReviewEvidenceMicrotasks(): Promise<void> {
	for (let index = 0; index < 40; index++) await Promise.resolve();
}

describe("public SDK Task execution retains its admitted workspace across move", () => {
	it("allocates Task numbers from an adopted store without a session artifact path", async () => {
		const harness = await createHarness(async context => {
			const label = assignmentLabel(context);
			return label ? yieldCall(label) : stopReply("Parent notification received.");
		});
		const parent = harness.session.sessionManager;
		const store = new ArtifactManager(path.join(harness.root, "adopted"));
		try {
			const existing = path.join(store.dir, "0-A-first.md");
			await Bun.write(existing, "prior result");
			parent.adoptArtifactManager(store);
			expect(parent.getArtifactsDir()).toBeNull();
			const id = await admit(harness, "adopted-task", [task("A-first")]);
			await harness.manager.getJob(id)?.promise;
			expect(recordFor(harness.manager, "A-first")?.subagentId).toBe("1-A-first");
			expect(await Bun.file(existing).text()).toBe("prior result");
		} finally {
			parent.releaseArtifactManager(store);
			await harness.dispose();
		}
	}, 30_000);

	it("refuses to move an explicit session with a live path-backed Task until its writes settle", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await createHarness(async context => {
			const label = assignmentLabel(context);
			if (!label) return stopReply("Parent notification received.");
			entered.resolve();
			await release.promise;
			return yieldCall(label);
		}, "explicit");
		const previousDir = getAgentDir();
		try {
			setAgentDir(harness.root);
			const parent = harness.session.sessionManager;
			const file = parent.getSessionFile();
			const id = await admit(harness, "explicit-task", [task("A-first")]);
			await awaitExecutionBoundary(harness, id, entered.promise);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("Task output is active");
			expect(parent.getSessionFile()).toBe(file);
			expect(parent.getCwd()).toBe(harness.cwdA);
			release.resolve();
			await harness.manager.getJob(id)?.promise;
			expect(recordFor(harness.manager, "A-first")?.status).toBe("completed");
			await parent.moveTo(harness.cwdB);
			expect(parent.getCwd()).toBe(harness.cwdB);
		} finally {
			release.resolve();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 30_000);

	it("revokes a completed explicit Task descriptor only when the move commits", async () => {
		const counts = new Map<TaskLabel, number>();
		const harness = await createHarness(async context => {
			const label = assignmentLabel(context);
			if (!label) return stopReply("Parent notification received.");
			const turn = (counts.get(label) ?? 0) + 1;
			counts.set(label, turn);
			return turn === 1 ? bashCall(label) : yieldCall(label);
		}, "explicit");
		const previousDir = getAgentDir();
		try {
			setAgentDir(harness.root);
			const parent = harness.session.sessionManager;
			const id = await admit(harness, "explicit-completed", [task("A-first")]);
			await harness.manager.getJob(id)?.promise;
			const completed = recordFor(harness.manager, "A-first");
			if (!completed) throw new Error("Expected the completed explicit Task record");
			expect(completed.status).toBe("completed");
			expect(completed.resumable).toBe(true);
			expect(harness.manager.getResumeDescriptor(completed.subagentId)).toBeDefined();
			expect(counts.get("A-first")).toBe(2);

			const failMove = parent.registerBeforeMoveListener(() => {
				throw new Error("withheld explicit move");
			});
			try {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("withheld explicit move");
			} finally {
				failMove();
			}
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(recordFor(harness.manager, "A-first")?.resumable).toBe(true);
			expect(harness.manager.getResumeDescriptor(completed.subagentId)).toBeDefined();

			const resumeDuringMove: unknown[] = [];
			const probeMove = parent.registerBeforeMoveListener(() => {
				resumeDuringMove.push(harness.manager.resumeSubagent(completed.subagentId, { ownerId: completed.ownerId }));
			});
			try {
				await parent.moveTo(harness.cwdB);
			} finally {
				probeMove();
			}
			expect(resumeDuringMove).toEqual([{ ok: false, reason: "resume_failed" }]);
			expect(parent.getCwd()).toBe(harness.cwdB);

			const moved = recordFor(harness.manager, "A-first");
			if (!moved) throw new Error("Expected the moved explicit Task record");
			expect(moved.status).toBe("completed");
			expect(moved.resumable).toBe(false);
			expect(harness.manager.getResumeDescriptor(moved.subagentId)).toBeUndefined();
			expect(harness.manager.resumeSubagent(moved.subagentId, { ownerId: moved.ownerId })).toEqual({
				ok: false,
				reason: "context_unavailable",
			});
			expect(counts.get("A-first")).toBe(2);
		} finally {
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 30_000);

	for (const movePath of ["manager", "move_session"] as const) {
		it(`keeps active and queued A tasks in A after ${movePath} while new work admitted from B runs in B`, async () => {
			const errors: string[] = [];
			const originalError = logger.error.bind(logger);
			const errorSpy = vi.spyOn(logger, "error").mockImplementation((message, ...args) => {
				if (errors.length < 16)
					errors.push(
						JSON.stringify({ message, args }, (_key, value) =>
							value instanceof Error ? { message: value.message, stack: value.stack } : value,
						),
					);
				originalError(message, ...args);
			});
			const firstAfterBash = Promise.withResolvers<void>();
			const releaseFirst = Promise.withResolvers<void>();
			const counts = new Map<TaskLabel, number>();
			let harness: Harness | undefined;
			try {
				harness = await createHarness(async context => {
					const label = assignmentLabel(context);
					if (!label) return stopReply("Parent notification received.");
					const turn = (counts.get(label) ?? 0) + 1;
					counts.set(label, turn);
					if (turn === 1) return bashCall(label);
					if (label === "A-first" && turn === 2) {
						firstAfterBash.resolve();
						await releaseFirst.promise;
					}
					return yieldCall(label);
				});

				const aJob = await admit(harness, "admit-a-batch", [task("A-first"), task("A-queued")]);
				await awaitExecutionBoundary(harness, aJob, firstAfterBash.promise);
				expect(counts.get("A-queued") ?? 0).toBe(0);
				expect(await fs.readFile(path.join(harness.cwdA, "A-first.out"), "utf8")).toBe("sentinel-A\n");
				expect(await fs.readFile(path.join(harness.cwdA, "A-first.cwd"), "utf8")).toBe(`${harness.cwdA}\n`);

				const sessionId = harness.session.sessionManager.getSessionId();
				if (movePath === "manager") await harness.session.sessionManager.moveTo(harness.cwdB);
				else {
					const move = harness.session.getToolForExecution("move_session");
					if (!move) throw new Error("Expected public move_session");
					await move.execute("move-with-pending-tasks", { path: "workspace-b" });
				}
				expect(harness.session.sessionManager.getCwd()).toBe(harness.cwdB);
				const bJob = await admit(harness, "admit-b-new", [task("B-new")]);
				// task.maxConcurrency is session-wide: B-new waits behind the permit A-first holds.
				expect(counts.get("B-new") ?? 0).toBe(0);

				releaseFirst.resolve();
				await harness.manager.getJob(bJob)?.promise;
				if (!(await Bun.file(path.join(harness.cwdB, "B-new.out")).exists())) {
					throw new Error(
						`Moved child bash did not produce output: ${JSON.stringify(harness.calls.flatMap(call => call.context.messages.filter(message => message.role === "toolResult")))}`,
					);
				}
				expect(await Bun.file(path.join(harness.cwdB, "B-new.out")).text()).toBe("sentinel-B\n");
				expect(await Bun.file(path.join(harness.cwdB, "B-new.cwd")).text()).toBe(`${harness.cwdB}\n`);

				await harness.manager.waitForAll();
				expect(harness.session.sessionManager.getSessionId()).toBe(sessionId);
				for (const label of ["A-first", "A-queued"] as const) {
					const completed = recordFor(harness.manager, label);
					if (completed?.status !== "completed") {
						const store = harness.session.sessionManager.getArtifactManager()?.getManagedStore();
						const selector = completed ? store?.readExpected(`${completed.subagentId}.md.selector.json`) : null;
						const selected = selector
							? (JSON.parse(Buffer.from(selector.bytes).toString("utf8")) as { outputFilename: string })
							: undefined;
						const output = selected ? store?.readExpected(selected.outputFilename) : null;
						throw new Error(
							`Task ${label} did not complete after relocation: ${output ? Buffer.from(output.bytes).toString("utf8") : "no recorded output"}; errors=${JSON.stringify(errors)}`,
						);
					}
					expect(recordFor(harness.manager, label)?.status).toBe("completed");
					const read = harness.session.getToolByName("read");
					if (!read) throw new Error("Expected guarded SDK read tool");
					const persisted = await read.execute(`read-${label}`, { path: `agent://${completed.subagentId}` });
					const text = persisted.content
						.filter(block => block.type === "text")
						.map(block => block.text)
						.join("\n");
					expect(text).toContain('"completed"');
					expect(text).toContain("true");
					expect(text).toContain(label);
					if (!(await Bun.file(path.join(harness.cwdA, `${label}.out`)).exists())) {
						const record = recordFor(harness.manager, label);
						throw new Error(
							`Missing ${label} execution output: ${JSON.stringify(record?.currentJobId ? harness.manager.getJob(record.currentJobId) : record)}`,
						);
					}
					expect(await Bun.file(path.join(harness.cwdA, `${label}.out`)).text()).toBe("sentinel-A\n");
					expect(await Bun.file(path.join(harness.cwdA, `${label}.cwd`)).text()).toBe(`${harness.cwdA}\n`);
				}
			} finally {
				releaseFirst.resolve();
				try {
					await harness?.dispose();
				} finally {
					errorSpy.mockRestore();
				}
			}
		}, 60_000);
	}

	it.each([
		"move to B",
		"failed switch rollback",
	])("resumes the same paused child from A after %s", async transition => {
		const pauseBoundary = Promise.withResolvers<void>();
		const releasePause = Promise.withResolvers<void>();
		const counts = new Map<TaskLabel, number>();
		let harness: Harness | undefined;
		try {
			harness = await createHarness(async context => {
				const label = assignmentLabel(context);
				if (!label) return stopReply("Parent notification received.");
				if (label !== "A-pause") throw new Error("Unexpected Task assignment in pause/resume case");
				const turn = (counts.get(label) ?? 0) + 1;
				counts.set(label, turn);
				if (turn === 1) return bashCall(label);
				if (turn === 2) {
					pauseBoundary.resolve();
					await releasePause.promise;
					return stopReply("Pause at this safe boundary.");
				}
				if (turn === 3) return bashCall("A-pause-resumed");
				return yieldCall(label);
			});

			const job = await admit(harness, "admit-a-pausable", [task("A-pause")]);
			await awaitExecutionBoundary(harness, job, pauseBoundary.promise);
			expect(await fs.readFile(path.join(harness.cwdA, "A-pause.out"), "utf8")).toBe("sentinel-A\n");
			const running = recordFor(harness.manager, "A-pause");
			if (!running) throw new Error("Expected the real child AgentSession subagent record");
			const pause = harness.manager.pauseSubagent(running.subagentId, { ownerId: running.ownerId });
			expect(pause.ok).toBe(true);
			releasePause.resolve();
			await harness.manager.waitForAll();

			const paused = recordFor(harness.manager, "A-pause");
			if (!paused) throw new Error("Expected the paused child record to be retained");
			expect(paused.status).toBe("paused");
			const originalId = paused.subagentId;
			const originalFile = paused.sessionFile;
			const artifacts = harness.session.sessionManager.getArtifactManager();
			if (!artifacts?.getManagedStore()) throw new Error("Expected real managed child transcript storage");
			const transcript = path.join(artifacts.dir, `${originalId}.jsonl`);
			expect(await Bun.file(transcript).exists()).toBe(true);

			const parent = harness.session.sessionManager;
			const parentSessionId = parent.getSessionId();
			if (transition === "move to B") {
				await parent.moveTo(harness.cwdB);
				expect(parent.getCwd()).toBe(harness.cwdB);
			} else {
				const other = SessionManager.create(
					harness.cwdA,
					SessionManager.managedDestination(harness.cwdA, harness.root),
				);
				other.appendMessage({ role: "user", content: "other", timestamp: 1 });
				await other.ensureOnDisk();
				await other.flush();
				const target = other.getSessionFile();
				await other.close();
				if (!target) throw new Error("Missing switch target");
				const generation = parent.getSessionIdentityGeneration();
				const control = harness.manager.getSubagentControlScope();
				const stage = vi.spyOn(parent, "stageAdoptedArtifactManagerForTransition").mockImplementationOnce(() => {
					throw new Error("reject switch with paused task");
				});
				try {
					await expect(harness.session.switchSession(target)).rejects.toThrow("reject switch with paused task");
				} finally {
					stage.mockRestore();
				}
				expect(parent.getSessionIdentityGeneration()).toBeGreaterThan(generation);
				expect(harness.manager.getSubagentControlScope()).not.toBe(control);
			}
			expect(harness.session.sessionManager.getSessionId()).toBe(parentSessionId);
			const resumed = harness.manager.resumeSubagent(originalId, { ownerId: paused.ownerId });
			expect(resumed.ok).toBe(true);
			await harness.manager.waitForAll();

			const completed = recordFor(harness.manager, "A-pause");
			expect(completed?.subagentId).toBe(originalId);
			expect(completed?.sessionFile).toBe(originalFile);
			expect(completed?.status).toBe("completed");
			expect(await Bun.file(path.join(harness.cwdA, "A-pause-resumed.out")).text()).toBe("sentinel-A\n");
			expect(await Bun.file(path.join(harness.cwdA, "A-pause-resumed.cwd")).text()).toBe(`${harness.cwdA}\n`);
		} finally {
			releasePause.resolve();
			await harness?.dispose();
		}
	}, 60_000);

	it("runs a Task in B after loading its implementation before a cold fork and moving the successor manager", async () => {
		const counts = new Map<TaskLabel, number>();
		let harness: Harness | undefined;
		try {
			harness = await createHarness(async context => {
				const label = assignmentLabel(context);
				if (!label) return stopReply("Parent notification received.");
				if (label !== "B-new") throw new Error(`Unexpected Task assignment after cold fork: ${label}`);
				const turn = (counts.get(label) ?? 0) + 1;
				counts.set(label, turn);
				if (turn === 1) return bashCall(label);
				return yieldCall(label);
			});
			await enableColdRetirement(harness.session);
			const registered = harness.session.getToolByName("task") as unknown as {
				materialize?: () => Promise<unknown>;
			};
			if (!registered?.materialize) throw new Error("Expected a lazy SDK Task implementation");
			await registered.materialize();

			const predecessorManager = harness.session.sessionManager;
			expect(await harness.session.fork()).toBe(true);
			const successorManager = harness.session.sessionManager;
			expect(successorManager).not.toBe(predecessorManager);
			await successorManager.moveTo(harness.cwdB);
			expect(harness.session.sessionManager.getCwd()).toBe(harness.cwdB);

			await admit(harness, "admit-b-after-cold-fork", [task("B-new")]);
			await harness.manager.waitForAll();
			const completed = recordFor(harness.manager, "B-new");
			if (completed?.status !== "completed") {
				throw new Error(`Task admitted after cold fork did not complete: ${JSON.stringify(completed)}`);
			}
			expect(await Bun.file(path.join(harness.cwdB, "B-new.out")).text()).toBe("sentinel-B\n");
			expect(await Bun.file(path.join(harness.cwdB, "B-new.cwd")).text()).toBe(`${harness.cwdB}\n`);
			expect(await Bun.file(path.join(harness.cwdA, "B-new.out")).exists()).toBe(false);
		} finally {
			await harness?.dispose();
		}
	}, 60_000);

	it("keeps an independent managed child's resumable Task across a shared move of an explicit parent", async () => {
		const counts = new Map<TaskLabel, number>();
		const harness = await createHarness(
			async context => {
				const label = assignmentLabel(context);
				if (!label) return stopReply("Parent notification received.");
				counts.set(label, (counts.get(label) ?? 0) + 1);
				return yieldCall(label);
			},
			"explicit",
			`${SOURCE_ID}-parent-endpoint`,
		);
		const previousDir = getAgentDir();
		try {
			setAgentDir(harness.root);
			const parent = harness.session.sessionManager;
			const childCwd = path.join(harness.root, "managed-child-workspace");
			const child = await harness.createChild({ cwd: childCwd, storage: "managed", agentId: "0-Child" });
			const childManager = child.sessionManager;

			const parentJob = await admit(harness, "explicit-parent-task", [task("A-first")]);
			await harness.manager.getJob(parentJob)?.promise;
			const parentRecord = recordFor(harness.manager, "A-first");
			if (!parentRecord) throw new Error("Expected the explicit parent Task record");

			const childJob = await admitFrom(child, "managed-child-task", [task("A-queued")]);
			await harness.manager.getJob(childJob)?.promise;
			const childRecord = recordFor(harness.manager, "A-queued");
			if (!childRecord) throw new Error("Expected the managed child Task record");
			expect(parentRecord.status).toBe("completed");
			expect(childRecord.status).toBe("completed");
			expect(parentRecord.resumable).toBe(true);
			expect(childRecord.resumable).toBe(true);
			expect(childRecord.ownerId).toBe("0-Child");
			expect(harness.manager.getResumeDescriptor(childRecord.subagentId)).toBeDefined();

			const endpointBefore = AsyncJobManager.endpointIdOf(harness.manager);
			if (!endpointBefore) throw new Error("Expected the parent endpoint before its explicit move");
			await parent.moveTo(harness.cwdB);
			expect(parent.getCwd()).toBe(harness.cwdB);
			expect(childManager.getCwd()).toBe(childCwd);
			const endpointAfter = AsyncJobManager.endpointIdOf(harness.manager);
			if (!endpointAfter) throw new Error("Expected the parent endpoint after its explicit move");
			expect(endpointAfter).not.toBe(endpointBefore);
			expect(AsyncJobManager.forEndpoint(endpointBefore)).toBeUndefined();
			expect(AsyncJobManager.forEndpoint(endpointAfter)).toBe(harness.manager);

			expect(parentRecord.resumable).toBe(false);
			expect(harness.manager.getResumeDescriptor(parentRecord.subagentId)).toBeUndefined();
			const movedChild = recordFor(harness.manager, "A-queued");
			expect(movedChild?.resumable).toBe(true);
			expect(harness.manager.getResumeDescriptor(childRecord.subagentId)).toBeDefined();
			const resumed = harness.manager.resumeSubagent(childRecord.subagentId, { ownerId: childRecord.ownerId });
			expect(resumed.ok).toBe(true);
			await harness.manager.waitForAll();
			expect(recordFor(harness.manager, "A-queued")?.status).toBe("completed");
			expect(counts.get("A-queued")).toBe(2);
			expect(counts.get("A-first")).toBe(1);
		} finally {
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("keeps a managed parent's resumable Task across a shared move of its explicit child", async () => {
		const enteredChild = Promise.withResolvers<void>();
		const releaseChild = Promise.withResolvers<void>();
		const counts = new Map<TaskLabel, number>();
		const harness = await createHarness(
			async context => {
				const label = assignmentLabel(context);
				if (!label) return stopReply("Parent notification received.");
				const turn = (counts.get(label) ?? 0) + 1;
				counts.set(label, turn);
				if (label === "A-first" && turn === 1) {
					enteredChild.resolve();
					await releaseChild.promise;
				}
				return yieldCall(label);
			},
			"managed",
			`${SOURCE_ID}-parent-endpoint-b`,
		);
		const previousDir = getAgentDir();
		try {
			setAgentDir(harness.root);
			const child = await harness.createChild({
				cwd: harness.cwdA,
				storage: "explicit",
				agentId: "0-Child",
				providerSessionId: `${SOURCE_ID}-child-endpoint-b`,
			});
			const childManager = child.sessionManager;

			const parentJob = await admit(harness, "managed-parent-task", [task("A-queued")]);
			await harness.manager.getJob(parentJob)?.promise;
			const parentRecord = recordFor(harness.manager, "A-queued");
			if (!parentRecord) throw new Error("Expected the managed parent Task record");

			const childJob = await admitFrom(child, "explicit-child-active", [task("A-first")]);
			await awaitExecutionBoundary(harness, childJob, enteredChild.promise);
			const childFile = childManager.getSessionFile();
			const endpointBefore = AsyncJobManager.endpointIdOf(harness.manager);
			if (!endpointBefore) throw new Error("Expected the shared parent endpoint before the child move");
			await expect(childManager.moveTo(harness.cwdB)).rejects.toThrow("Task output is active");
			expect(childManager.getSessionFile()).toBe(childFile);
			expect(childManager.getCwd()).toBe(harness.cwdA);
			releaseChild.resolve();
			await harness.manager.getJob(childJob)?.promise;
			const childRecord = recordFor(harness.manager, "A-first");
			if (!childRecord) throw new Error("Expected the explicit child Task record");
			expect(childRecord.status).toBe("completed");
			expect(childRecord.resumable).toBe(true);
			expect(parentRecord.resumable).toBe(true);

			await childManager.moveTo(harness.cwdB);
			expect(childManager.getCwd()).toBe(harness.cwdB);
			expect(AsyncJobManager.endpointIdOf(harness.manager)).toBe(endpointBefore);
			expect(AsyncJobManager.forEndpoint(endpointBefore)).toBe(harness.manager);

			const movedChild = recordFor(harness.manager, "A-first");
			expect(movedChild?.resumable).toBe(false);
			expect(harness.manager.getResumeDescriptor(childRecord.subagentId)).toBeUndefined();
			expect(harness.manager.resumeSubagent(childRecord.subagentId, { ownerId: childRecord.ownerId })).toEqual({
				ok: false,
				reason: "context_unavailable",
			});
			expect(recordFor(harness.manager, "A-queued")?.resumable).toBe(true);
			expect(harness.manager.getResumeDescriptor(parentRecord.subagentId)).toBeDefined();
			const resumed = harness.manager.resumeSubagent(parentRecord.subagentId, { ownerId: parentRecord.ownerId });
			expect(resumed.ok).toBe(true);
			await harness.manager.waitForAll();
			expect(recordFor(harness.manager, "A-queued")?.status).toBe("completed");
			expect(counts.get("A-queued")).toBe(2);
			expect(counts.get("A-first")).toBe(1);
		} finally {
			releaseChild.resolve();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("guards an adopted explicit artifact store while a Task runs and revokes it only on move commit", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const counts = new Map<TaskLabel, number>();
		const harness = await createHarness(async context => {
			const label = assignmentLabel(context);
			if (!label) return stopReply("Parent notification received.");
			const turn = (counts.get(label) ?? 0) + 1;
			counts.set(label, turn);
			if (turn === 1) {
				entered.resolve();
				await release.promise;
			}
			return yieldCall(label);
		}, "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected an explicit transcript file");
		const artifactsDir = file.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true });
		const store = new ArtifactManager(artifactsDir);
		try {
			setAgentDir(harness.root);
			parent.adoptArtifactManager(store);
			expect(parent.getArtifactsDir()).toBeNull();
			const id = await admit(harness, "adopted-explicit-task", [task("A-first")]);
			await awaitExecutionBoundary(harness, id, entered.promise);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("Task output is active");
			expect(parent.getSessionFile()).toBe(file);
			expect(parent.getCwd()).toBe(harness.cwdA);
			release.resolve();
			await harness.manager.getJob(id)?.promise;
			const completed = recordFor(harness.manager, "A-first");
			if (!completed) throw new Error("Expected the completed adopted-store Task record");
			expect(completed.status).toBe("completed");
			expect(completed.resumable).toBe(true);
			expect(completed.taskPathStore).toBe(path.resolve(artifactsDir));
			expect(harness.manager.getResumeDescriptor(completed.subagentId)).toBeDefined();

			await parent.moveTo(harness.cwdB);
			expect(parent.getCwd()).toBe(harness.cwdB);
			const movedFile = parent.getSessionFile();
			if (!movedFile) throw new Error("Expected the moved explicit transcript file");
			const movedArtifactsDir = movedFile.slice(0, -6);
			expect(parent.getArtifactManager()?.dir).toBe(path.resolve(movedArtifactsDir));
			const moved = recordFor(harness.manager, "A-first");
			if (!moved) throw new Error("Expected the moved adopted-store Task record");
			expect(moved.resumable).toBe(false);
			expect(harness.manager.getResumeDescriptor(completed.subagentId)).toBeUndefined();
			expect(harness.manager.resumeSubagent(completed.subagentId, { ownerId: completed.ownerId })).toEqual({
				ok: false,
				reason: "context_unavailable",
			});
			expect(counts.get("A-first")).toBe(1);

			const afterMoveId = await admit(harness, "adopted-explicit-task-after-move", [task("B-new")]);
			await harness.manager.getJob(afterMoveId)?.promise;
			expect(recordFor(harness.manager, "B-new")?.status).toBe("completed");
			expect(counts.get("B-new")).toBe(1);
		} finally {
			release.resolve();
			parent.releaseArtifactManager(store);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 30_000);

	it("protects a nested Task store during a parent nested move and keeps an independent sibling resumable", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const counts = new Map<TaskLabel, number>();
		const harness = await createHarness(
			async context => {
				const label = assignmentLabel(context);
				if (!label) return stopReply("Parent notification received.");
				const turn = (counts.get(label) ?? 0) + 1;
				counts.set(label, turn);
				if (label === "A-first" && turn === 1) {
					entered.resolve();
					await release.promise;
				}
				return yieldCall(label);
			},
			"explicit",
			`${SOURCE_ID}-parent-nested-move`,
		);
		const previousDir = getAgentDir();
		try {
			setAgentDir(harness.root);
			const parent = harness.session.sessionManager;
			const parentFile = parent.getSessionFile();
			if (!parentFile) throw new Error("Expected an explicit parent transcript");
			const parentArtifactsDir = parentFile.slice(0, -6);
			const nested = await harness.createChild({
				cwd: harness.cwdA,
				storage: "explicit",
				agentId: "0-Nested",
				providerSessionId: `${SOURCE_ID}-nested-child`,
				sessionDir: path.join(parentArtifactsDir, "nested"),
			});
			const sibling = await harness.createChild({
				cwd: harness.cwdA,
				storage: "explicit",
				agentId: "0-Sibling",
				providerSessionId: `${SOURCE_ID}-sibling-child`,
				sessionDir: `${parentArtifactsDir}-sibling`,
			});

			const nestedJob = await admitFrom(nested, "nested-active", [task("A-first")]);
			await awaitExecutionBoundary(harness, nestedJob, entered.promise);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("Task output is active");
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(parentFile);
			release.resolve();
			await harness.manager.getJob(nestedJob)?.promise;
			const nestedRecord = recordFor(harness.manager, "A-first");
			if (!nestedRecord) throw new Error("Expected the nested Task record");
			const nestedStore = nestedRecord.taskPathStore;
			if (!nestedStore) throw new Error("Expected a path-backed nested Task store");
			expect(path.relative(parentArtifactsDir, nestedStore).startsWith("..")).toBe(false);

			const siblingJob = await admitFrom(sibling, "sibling-completed", [task("A-queued")]);
			await harness.manager.getJob(siblingJob)?.promise;
			const siblingRecord = recordFor(harness.manager, "A-queued");
			if (!siblingRecord) throw new Error("Expected the independent sibling Task record");
			const siblingStore = siblingRecord.taskPathStore;
			if (!siblingStore) throw new Error("Expected a path-backed sibling Task store");
			expect(siblingStore.startsWith(parentArtifactsDir)).toBe(true);
			expect(path.relative(parentArtifactsDir, siblingStore).startsWith("..")).toBe(true);
			expect(nestedRecord.status).toBe("completed");
			expect(nestedRecord.resumable).toBe(true);
			expect(siblingRecord.status).toBe("completed");
			expect(siblingRecord.resumable).toBe(true);
			expect(harness.manager.getResumeDescriptor(nestedRecord.subagentId)).toBeDefined();
			expect(harness.manager.getResumeDescriptor(siblingRecord.subagentId)).toBeDefined();

			const duringMove: unknown[] = [];
			const probeMove = parent.registerBeforeMoveListener(() => {
				try {
					harness.manager.register("task", "nested-registration-probe", async () => "unexpected", {
						taskPathStore: nestedStore,
					});
					duringMove.push({ registration: "allowed" });
				} catch (error) {
					duringMove.push({ registration: error instanceof Error ? error.message : String(error) });
				}
				duringMove.push({
					resume: harness.manager.resumeSubagent(nestedRecord.subagentId, { ownerId: nestedRecord.ownerId }),
				});
			});
			try {
				await parent.moveTo(harness.cwdB);
			} finally {
				probeMove();
			}
			expect(duringMove).toEqual([
				{ registration: "Session Task output paths are moving." },
				{ resume: { ok: false, reason: "resume_failed" } },
			]);
			expect(parent.getCwd()).toBe(harness.cwdB);

			let postMoveRegistration: string | undefined;
			try {
				harness.manager.register("task", "nested-post-move-registration-probe", async () => "unexpected", {
					taskPathStore: nestedStore,
				});
			} catch (error) {
				postMoveRegistration = error instanceof Error ? error.message : String(error);
			}
			expect(postMoveRegistration).toBe("Session Task output path has moved.");

			const movedNested = recordFor(harness.manager, "A-first");
			expect(movedNested?.resumable).toBe(false);
			expect(harness.manager.getResumeDescriptor(nestedRecord.subagentId)).toBeUndefined();
			expect(harness.manager.resumeSubagent(nestedRecord.subagentId, { ownerId: nestedRecord.ownerId })).toEqual({
				ok: false,
				reason: "context_unavailable",
			});
			const movedSibling = recordFor(harness.manager, "A-queued");
			expect(movedSibling?.resumable).toBe(true);
			expect(harness.manager.getResumeDescriptor(siblingRecord.subagentId)).toBeDefined();
			const resumed = harness.manager.resumeSubagent(siblingRecord.subagentId, { ownerId: siblingRecord.ownerId });
			expect(resumed.ok).toBe(true);
			await harness.manager.waitForAll();
			expect(recordFor(harness.manager, "A-queued")?.status).toBe("completed");
			expect(counts.get("A-queued")).toBe(2);
			expect(counts.get("A-first")).toBe(1);
		} finally {
			release.resolve();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("guards an active explicit Task whose adopted store lives outside the moving tree and revokes only that transcript owner", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const counts = new Map<TaskLabel, number>();
		const harness = await createHarness(async context => {
			const label = assignmentLabel(context);
			if (!label) return stopReply("Parent notification received.");
			const turn = (counts.get(label) ?? 0) + 1;
			counts.set(label, turn);
			if (label === "A-first" && turn === 1) {
				entered.resolve();
				await release.promise;
			}
			return yieldCall(label);
		}, "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected an explicit transcript file");
		const storeDir = path.join(harness.root, "adopted-external-store");
		await fs.mkdir(storeDir, { recursive: true });
		const store = new ArtifactManager(storeDir);
		try {
			setAgentDir(harness.root);
			parent.adoptArtifactManager(store);
			const id = await admit(harness, "adopted-external-task", [task("A-first")]);
			await awaitExecutionBoundary(harness, id, entered.promise);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("Task output is active");
			expect(parent.getSessionFile()).toBe(file);
			expect(parent.getCwd()).toBe(harness.cwdA);
			release.resolve();
			await harness.manager.getJob(id)?.promise;
			const completed = recordFor(harness.manager, "A-first");
			if (!completed) throw new Error("Expected the completed external-store Task record");
			expect(completed.status).toBe("completed");
			expect(completed.resumable).toBe(true);
			expect(completed.taskPathStore).toBe(path.resolve(storeDir));
			expect(harness.manager.getResumeDescriptor(completed.subagentId)).toBeDefined();

			await parent.moveTo(harness.cwdB);
			expect(parent.getCwd()).toBe(harness.cwdB);
			expect(parent.getArtifactManager()?.dir).toBe(path.resolve(storeDir));
			const moved = recordFor(harness.manager, "A-first");
			if (!moved) throw new Error("Expected the moved external-store Task record");
			expect(moved.resumable).toBe(false);
			expect(harness.manager.getResumeDescriptor(completed.subagentId)).toBeUndefined();
			expect(harness.manager.resumeSubagent(completed.subagentId, { ownerId: completed.ownerId })).toEqual({
				ok: false,
				reason: "context_unavailable",
			});
			expect(counts.get("A-first")).toBe(1);

			const afterMoveId = await admit(harness, "adopted-external-task-after-move", [task("B-new")]);
			await harness.manager.getJob(afterMoveId)?.promise;
			expect(recordFor(harness.manager, "B-new")?.status).toBe("completed");
			expect(counts.get("B-new")).toBe(1);
		} finally {
			release.resolve();
			parent.releaseArtifactManager(store);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 30_000);

	it("refuses a move when an adopted store overlaps the session artifact tree ambiguously", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		try {
			setAgentDir(harness.root);
			const parent = harness.session.sessionManager;
			const file = parent.getSessionFile();
			if (!file) throw new Error("Expected an explicit transcript file");
			const store = new ArtifactManager(path.dirname(file));
			parent.adoptArtifactManager(store);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow(
				"Cannot prove the adopted artifact store relocation",
			);
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			parent.releaseArtifactManager(store);
		} finally {
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 30_000);

	it("treats a case-only sibling adopted store as external on case-sensitive Windows semantics", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		const previousOptions = PathContainmentTestHooks.options;
		try {
			setAgentDir(harness.root);
			// Windows cannot run on this host: keep POSIX path shapes and inject
			// Windows case-sensitive directory semantics.
			PathContainmentTestHooks.options = {
				platform: "win32",
				pathApi: path.posix,
				directoryCaseSensitive: () => true,
			};
			const parent = harness.session.sessionManager;
			const file = parent.getSessionFile();
			if (!file) throw new Error("Expected an explicit transcript file");
			const oldArtifactDir = file.slice(0, -6);
			const baseName = path.basename(oldArtifactDir);
			const siblingName = baseName.toUpperCase();
			if (siblingName === baseName) throw new Error("Expected a session artifact directory with cased characters");
			await fs.mkdir(oldArtifactDir, { recursive: true });
			const siblingStoreDir = path.join(path.dirname(oldArtifactDir), siblingName);
			await fs.mkdir(siblingStoreDir, { recursive: true });
			await Bun.write(path.join(siblingStoreDir, "marker.txt"), "sibling store survives\n");
			const store = new ArtifactManager(siblingStoreDir);
			parent.adoptArtifactManager(store);
			await parent.moveTo(harness.cwdB);
			expect(parent.getCwd()).toBe(harness.cwdB);
			expect(parent.getArtifactManager()?.dir).toBe(path.resolve(siblingStoreDir));
			expect(await Bun.file(path.join(siblingStoreDir, "marker.txt")).text()).toBe("sibling store survives\n");
			parent.releaseArtifactManager(store);
		} finally {
			PathContainmentTestHooks.options = previousOptions;
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 30_000);

	it("rejects a nested Task admission deferred across its parent move and after commit", async () => {
		const harness = await createHarness(
			async context => {
				const label = assignmentLabel(context);
				if (!label) return stopReply("Parent notification received.");
				return yieldCall(label);
			},
			"explicit",
			`${SOURCE_ID}-parent-nested-deferred`,
			{ forkContext: true },
		);
		const previousDir = getAgentDir();
		const forkEntered = Promise.withResolvers<void>();
		const releaseFork = Promise.withResolvers<void>();
		let restoreSeedSpy: (() => void) | undefined;
		let pendingAdmission: Promise<unknown> | undefined;
		try {
			setAgentDir(harness.root);
			const parent = harness.session.sessionManager;
			const parentFile = parent.getSessionFile();
			if (!parentFile) throw new Error("Expected an explicit parent transcript");
			const parentArtifactsDir = parentFile.slice(0, -6);
			const nested = await harness.createChild({
				cwd: harness.cwdA,
				storage: "explicit",
				agentId: "0-Nested",
				providerSessionId: `${SOURCE_ID}-nested-deferred`,
				sessionDir: path.join(parentArtifactsDir, "nested-deferred"),
				forkContext: true,
			});
			const originalBuildForkSeed = nested.buildForkContextSeed.bind(nested);
			const seedSpy = vi.spyOn(nested, "buildForkContextSeed").mockImplementation(async options => {
				forkEntered.resolve();
				await releaseFork.promise;
				return originalBuildForkSeed(options);
			});
			restoreSeedSpy = () => seedSpy.mockRestore();
			const tool = nested.getToolForExecution("task");
			if (!tool) throw new Error("Expected a guarded public SDK Task tool");
			const pending = tool.execute("nested-deferred-admission", {
				agent: "executor",
				tasks: [{ ...task("A-first"), inheritContext: "bounded" }],
			});
			pendingAdmission = pending;
			await forkEntered.promise;

			await parent.moveTo(harness.cwdB);
			expect(parent.getCwd()).toBe(harness.cwdB);
			releaseFork.resolve();
			const deferredResult = (await pending) as {
				content: Array<{ type: string; text?: string }>;
			};
			const deferredText = deferredResult.content
				.filter(block => block.type === "text")
				.map(block => block.text ?? "")
				.join("\n");
			expect(deferredText).toContain("Session Task output path has moved.");

			const postMoveResult = await tool.execute("nested-post-move-admission", {
				agent: "executor",
				tasks: [{ ...task("B-new"), inheritContext: "bounded" }],
			});
			const postMoveText = postMoveResult.content
				.filter(block => block.type === "text")
				.map(block => block.text ?? "")
				.join("\n");
			expect(postMoveText).toContain("Session Task output path has moved.");
			expect(harness.manager.getSubagentRecords()).toHaveLength(0);
		} finally {
			releaseFork.resolve();
			await pendingAdmission?.catch(() => {});
			restoreSeedSpy?.();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("fences a move lease adoption from the unadopted state during beforeMove", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		try {
			setAgentDir(harness.root);
			const parent = harness.session.sessionManager;
			const file = parent.getSessionFile();
			if (!file) throw new Error("Expected an explicit transcript file");
			const artifactsDir = file.slice(0, -6);
			await fs.mkdir(artifactsDir, { recursive: true, mode: 0o700 });
			await Bun.write(path.join(artifactsDir, "source-artifact.txt"), "source\n");
			const candidate = new ArtifactManager(artifactsDir);
			const remove = parent.registerBeforeMoveListener(() => {
				parent.adoptArtifactManager(candidate);
			});
			try {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow(
					"Adopted artifact authority changed during move validation.",
				);
			} finally {
				remove();
			}
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			expect(parent.isArtifactManagerAuthorized(candidate)).toBe(false);
			expect(await Bun.file(path.join(artifactsDir, "source-artifact.txt")).text()).toBe("source\n");
		} finally {
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 30_000);

	it("fences a move lease release during publication before physical relocation", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected an explicit transcript file");
		const artifactsDir = file.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true, mode: 0o700 });
		await Bun.write(path.join(artifactsDir, "kept.txt"), "kept\n");
		const store = new ArtifactManager(artifactsDir);
		try {
			setAgentDir(harness.root);
			parent.adoptArtifactManager(store);
			const remove = parent.registerMovePublicationListener(() => {
				parent.releaseArtifactManager(store);
			});
			try {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow(
					"Adopted artifact authority changed during move validation.",
				);
			} finally {
				remove();
			}
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			expect(parent.isArtifactManagerAuthorized(store)).toBe(true);
			expect(await Bun.file(path.join(artifactsDir, "kept.txt")).text()).toBe("kept\n");
			parent.releaseArtifactManager(store);
			expect(parent.isArtifactManagerAuthorized(store)).toBe(false);
		} finally {
			parent.releaseArtifactManager(store);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 30_000);

	it("keeps the original release handle across a move lease rollback snapshot after switch failure", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected an explicit transcript file");
		const artifactsDir = file.slice(0, -6);
		await fs.mkdir(artifactsDir, { recursive: true, mode: 0o700 });
		await fs.chmod(artifactsDir, 0o700);
		await Bun.write(path.join(artifactsDir, "kept.txt"), "kept\n");
		const store = new ArtifactManager(artifactsDir);
		try {
			setAgentDir(harness.root);
			parent.adoptArtifactManager(store);
			await parent.moveTo(harness.cwdB);
			expect(parent.getCwd()).toBe(harness.cwdB);
			const movedFile = parent.getSessionFile();
			if (!movedFile) throw new Error("Expected the moved explicit transcript file");
			const movedManager = parent.getArtifactManager();
			if (!movedManager) throw new Error("Expected the relocated adopted manager");
			expect(movedManager.dir).toBe(path.resolve(movedFile.slice(0, -6)));

			const other = SessionManager.create(
				harness.cwdA,
				SessionManager.managedDestination(harness.cwdA, harness.root),
			);
			other.appendMessage({ role: "user", content: "switch target", timestamp: 1 });
			await other.ensureOnDisk();
			await other.flush();
			const target = other.getSessionFile();
			if (!target) throw new Error("Missing switch target");
			await other.close();
			const originalStage = parent.stageAdoptedArtifactManagerForTransition.bind(parent);
			const stage = vi.spyOn(parent, "stageAdoptedArtifactManagerForTransition").mockImplementationOnce(() => {
				originalStage();
				throw new Error("reject switch after moved adoption");
			});
			try {
				await expect(harness.session.switchSession(target)).rejects.toThrow("reject switch after moved adoption");
			} finally {
				stage.mockRestore();
			}
			expect(parent.getCwd()).toBe(harness.cwdB);
			expect(parent.getSessionFile()).toBe(movedFile);
			expect(parent.isArtifactManagerAuthorized(movedManager)).toBe(true);
			parent.releaseArtifactManager(store);
			expect(parent.isArtifactManagerAuthorized(movedManager)).toBe(false);
		} finally {
			parent.releaseArtifactManager(store);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("relocates an adopted aliased store across a move physical publication", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const artifactsDir = file.slice(0, -6);
		const aliasRoot = path.join(harness.root, "adopted-alias-root");
		const storeDir = path.join(aliasRoot, path.basename(artifactsDir), "nested");
		await fs.symlink(path.dirname(file), aliasRoot, "dir");
		await fs.mkdir(storeDir, { recursive: true, mode: 0o700 });
		const store = new ArtifactManager(storeDir);
		try {
			setAgentDir(harness.root);
			const source = new ArtifactManager(await fs.realpath(storeDir));
			parent.adoptArtifactManager(source);
			const existingId = await parent.saveArtifact("aliased before move", "sdk");
			if (!existingId) throw new Error("Expected an aliased artifact before the move");
			expect(await parent.readArtifactText(existingId)).toBe("aliased before move");
			parent.adoptArtifactManager(store);
			expect(parent.getArtifactManager()).toBe(store);

			await parent.moveTo(harness.cwdB);
			expect(parent.getCwd()).toBe(harness.cwdB);
			const movedFile = parent.getSessionFile();
			if (!movedFile) throw new Error("Expected a moved managed transcript file");
			const expectedDir = path.resolve(path.join(movedFile.slice(0, -6), "nested"));
			const movedManager = parent.getArtifactManager();
			if (!movedManager) throw new Error("Expected a relocated adopted manager");
			expect(movedManager.dir).toBe(expectedDir);
			await expect(fs.stat(storeDir)).rejects.toThrow();
			expect(await parent.readArtifactText(existingId)).toBe("aliased before move");
			const writtenId = await parent.saveArtifact("aliased after move", "sdk");
			if (!writtenId) throw new Error("Expected a new aliased artifact after the move");
			expect(await parent.readArtifactText(writtenId)).toBe("aliased after move");
		} finally {
			parent.releaseArtifactManager(store);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("rolls back a managed move physical publication when header patching fails", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		let original: ArtifactManager | undefined;
		try {
			setAgentDir(harness.root);
			original = parent.getArtifactManager() ?? undefined;
			if (!original) throw new Error("Expected a managed artifact manager");
			if (!original.getManagedStore()) throw new Error("Expected managed adopted artifact authority");
			parent.adoptArtifactManager(original);
			const existingId = await parent.saveArtifact("retained before failed move", "sdk");
			if (!existingId) throw new Error("Expected a retained artifact before the failed move");
			let patchReached = false;
			SessionManagerTestHooks.beforeHeaderPatch = patch => {
				if (patch.cwd !== undefined) {
					patchReached = true;
					throw new Error("move physical header rejected");
				}
			};
			try {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("move physical header rejected");
			} finally {
				SessionManagerTestHooks.beforeHeaderPatch = undefined;
			}
			expect(patchReached).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			const rebound = parent.getArtifactManager();
			if (!rebound) throw new Error("Expected a rebound adopted manager");
			expect(rebound).not.toBe(original);
			expect(rebound.getManagedStore()).toBeDefined();
			expect(parent.isArtifactManagerAuthorized(rebound)).toBe(true);
			parent.releaseArtifactManager(original);
			expect(parent.isArtifactManagerAuthorized(rebound)).toBe(false);
		} finally {
			if (original) parent.releaseArtifactManager(original);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("proves settlement before publishing completions during a managed move rollback", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const previousRewriteFence = SessionManagerTestHooks.beforeRewriteFence;
		const bashMarker = "settlement-proof-bash-original";
		const bashText = `${bashMarker}\n${"b".repeat(16_384)}`;
		const asyncMarker = "settlement-proof-async-original";
		const asyncText = `${asyncMarker}\n${"a".repeat(16_384)}`;
		const rewriteEntered = Promise.withResolvers<void>();
		const releaseRewrite = Promise.withResolvers<void>();
		let paused = false;
		try {
			setAgentDir(harness.root);
			const publisher = parent.captureArtifactPublication();
			SessionManagerTestHooks.beforeRewriteFence = async () => {
				if (paused || !parent.hasPendingCwdMove()) return;
				paused = true;
				rewriteEntered.resolve();
				await releaseRewrite.promise;
				throw new Error("settlement-proof move rewrite rejected");
			};
			const moving = parent.moveTo(harness.cwdB);
			await rewriteEntered.promise;
			expect(parent.hasPendingCwdMove()).toBe(true);
			let publicationSettled = false;
			const bashSaved = publisher(bashText, "bash-original").then(id => {
				publicationSettled = true;
				return id;
			});
			const asyncFormatted = formatAsyncResultForFollowUp(parent, asyncText).then(formatted => {
				publicationSettled = true;
				return formatted;
			});
			await Promise.resolve();
			await Promise.resolve();
			expect(publicationSettled).toBe(false);
			expect(await countFilesContaining(harness.root, bashMarker)).toBe(0);
			expect(await countFilesContaining(harness.root, asyncMarker)).toBe(0);
			releaseRewrite.resolve();
			await expect(moving).rejects.toThrow("settlement-proof move rewrite rejected");
			const bashId = await bashSaved;
			if (!bashId) throw new Error("Expected original Bash output to persist after rollback");
			const formatted = await asyncFormatted;
			const asyncId = /artifact:\/\/(\d+)/u.exec(formatted)?.[1];
			if (!asyncId) throw new Error("Expected async completion artifact reference after rollback");
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			expect(await parent.readArtifactText(bashId)).toBe(bashText);
			expect(await parent.readArtifactText(asyncId)).toBe(asyncText);
			const artifactsDir = parent.getArtifactsDir();
			if (!artifactsDir) throw new Error("Expected source artifacts directory after rollback");
			const bashPath = await parent.getArtifactPath(bashId);
			if (!bashPath) throw new Error("Expected persisted Bash artifact path after rollback");
			expect(bashPath.startsWith(artifactsDir)).toBe(true);
			expect(await countFilesContaining(harness.root, bashMarker)).toBe(1);
			expect(await countFilesContaining(harness.root, asyncMarker)).toBe(1);
		} finally {
			SessionManagerTestHooks.beforeRewriteFence = previousRewriteFence;
			releaseRewrite.resolve();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("publishes completions during a managed move only after the destination commits", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const previousRewriteFence = SessionManagerTestHooks.beforeRewriteFence;
		const marker = "settlement-proof-commit-original";
		const content = `${marker}\n${"c".repeat(16_384)}`;
		const rewriteEntered = Promise.withResolvers<void>();
		const releaseRewrite = Promise.withResolvers<void>();
		let paused = false;
		try {
			setAgentDir(harness.root);
			const publisher = parent.captureArtifactPublication();
			SessionManagerTestHooks.beforeRewriteFence = async () => {
				if (paused || !parent.hasPendingCwdMove()) return;
				paused = true;
				rewriteEntered.resolve();
				await releaseRewrite.promise;
			};
			const moving = parent.moveTo(harness.cwdB);
			await rewriteEntered.promise;
			expect(parent.hasPendingCwdMove()).toBe(true);
			let publicationSettled = false;
			const saved = publisher(content, "bash-original").then(id => {
				publicationSettled = true;
				return id;
			});
			await Promise.resolve();
			await Promise.resolve();
			expect(publicationSettled).toBe(false);
			expect(await countFilesContaining(harness.root, marker)).toBe(0);
			releaseRewrite.resolve();
			await expect(moving).resolves.toBeUndefined();
			const artifactId = await saved;
			if (!artifactId) throw new Error("Expected completion artifact after committed move");
			expect(parent.getCwd()).toBe(harness.cwdB);
			expect(parent.getSessionFile()).not.toBe(file);
			expect(await parent.readArtifactText(artifactId)).toBe(content);
			const artifactsDir = parent.getArtifactsDir();
			if (!artifactsDir) throw new Error("Expected destination artifacts directory after commit");
			const artifactPath = await parent.getArtifactPath(artifactId);
			if (!artifactPath) throw new Error("Expected persisted completion artifact path after commit");
			expect(artifactPath.startsWith(artifactsDir)).toBe(true);
			expect(await countFilesContaining(harness.root, marker)).toBe(1);
		} finally {
			SessionManagerTestHooks.beforeRewriteFence = previousRewriteFence;
			releaseRewrite.resolve();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("holds a managed child's actual Bash spill at the parent move lease boundary and publishes it to the destination", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-task-move-spill-lease-boundary-"));
		const readyPath = path.join(root, "spill-ready");
		const goPath = path.join(root, "spill-go");
		const donePath = path.join(root, "spill-done");
		const assignmentToken = "spill-lease-boundary-assignment";
		const spillMarker = "managed-child-spill-lease-boundary";
		const command = `printf ready > '${readyPath}'; while [ ! -f '${goPath}' ]; do sleep 0.02; done; part1='managed-child-spill'; part2='-lease-boundary'; line="$part1$part2"; i=0; while [ "$i" -lt 240 ]; do printf '%s\\n' "$line"; i=$((i + 1)); done; printf done > '${donePath}'`;
		let childTurns = 0;
		const harness = await createHarness(async context => {
			const latestUser = context.messages.toReversed().find(message => message.role === "user");
			const text = latestUser
				? typeof latestUser.content === "string"
					? latestUser.content
					: latestUser.content
							.filter(block => block.type === "text")
							.map(block => block.text)
							.join("\n")
				: "";
			if (!text.includes(assignmentToken)) return stopReply("Parent notification received.");
			childTurns += 1;
			if (childTurns === 1) {
				return {
					content: [
						{
							type: "toolCall",
							id: "spill-lease-boundary-bash",
							name: "bash",
							arguments: { command, timeout: 20 },
						},
					],
					stopReason: "toolUse",
				};
			}
			return yieldCall("A-first");
		});
		const previousDir = getAgentDir();
		const previousRewriteFence = SessionManagerTestHooks.beforeRewriteFence;
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const rewriteEntered = Promise.withResolvers<void>();
		const releaseRewrite = Promise.withResolvers<void>();
		let paused = false;
		try {
			setAgentDir(harness.root);
			const jobId = await admit(harness, "managed-child-spill-lease-boundary", [
				{
					id: "A-first",
					description: "managed child Bash spill lease boundary",
					assignment: `${assignmentToken}: run the gated Bash command and emit its spill output.`,
				},
			]);
			const job = harness.manager.getJob(jobId);
			if (!job) throw new Error("Expected the admitted managed Task job");
			let jobSettled = false;
			const observedJob = job.promise.then(
				() => {
					jobSettled = true;
				},
				() => {
					jobSettled = true;
				},
			);
			await waitForFile(readyPath);
			SessionManagerTestHooks.beforeRewriteFence = async () => {
				if (paused || !parent.hasPendingCwdMove()) return;
				paused = true;
				rewriteEntered.resolve();
				await releaseRewrite.promise;
			};
			const moving = parent.moveTo(harness.cwdB);
			await rewriteEntered.promise;
			expect(parent.hasPendingCwdMove()).toBe(true);
			await Bun.write(goPath, "go");
			await waitForFile(donePath);
			await Bun.sleep(25);
			expect(jobSettled).toBe(false);
			expect(await countFilesContaining(harness.root, spillMarker)).toBe(0);
			releaseRewrite.resolve();
			await expect(moving).resolves.toBeUndefined();
			await observedJob;
			expect(jobSettled).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdB);
			expect(parent.getSessionFile()).not.toBe(file);
			expect(recordFor(harness.manager, "A-first")?.status).toBe("completed");
			const artifacts = parent.getArtifactManager();
			if (!artifacts) throw new Error("Expected the destination managed artifact manager");
			expect(artifacts.getManagedStore()).toBeDefined();
			expect(await countArtifactFilesContaining(artifacts.dir, spillMarker)).toBeGreaterThan(0);
		} finally {
			releaseRewrite.resolve();
			await Bun.write(goPath, "go").catch(() => undefined);
			SessionManagerTestHooks.beforeRewriteFence = previousRewriteFence;
			setAgentDir(previousDir);
			await harness.dispose();
			await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
		}
	}, 60_000);

	it("delivery proof: holds an actual managed autorouting staged child's Bash spill at the parent move lease boundary", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-autorouting-staged-delivery-proof-"));
		const readyPath = path.join(root, "autorouting-spill-ready");
		const goPath = path.join(root, "autorouting-spill-go");
		const donePath = path.join(root, "autorouting-spill-done");
		const assignmentToken = "autorouting-staged-delivery-proof-assignment";
		const spillMarker = "managed-stage-spill-delivery-proof";
		const command = `printf ready > '${readyPath}'; while [ ! -f '${goPath}' ]; do sleep 0.02; done; part1='managed-stage-spill'; part2='-delivery-proof'; line="$part1$part2"; i=0; while [ "$i" -lt 240 ]; do printf '%s\\n' "$line"; i=$((i + 1)); done; printf done > '${donePath}'`;
		let childTurns = 0;
		const harness = await createHarness(
			async context => {
				const latestUser = context.messages.toReversed().find(message => message.role === "user");
				const text = latestUser
					? typeof latestUser.content === "string"
						? latestUser.content
						: latestUser.content
								.filter(block => block.type === "text")
								.map(block => block.text)
								.join("\n")
					: "";
				if (!text.includes(assignmentToken)) return stopReply("Parent notification received.");
				childTurns += 1;
				if (childTurns === 1) {
					return {
						content: [
							{
								type: "toolCall",
								id: "autorouting-staged-delivery-proof-bash",
								name: "bash",
								arguments: { command, timeout: 20 },
							},
						],
						stopReason: "toolUse",
					};
				}
				return yieldCall("A-first");
			},
			"managed",
			undefined,
			{ autorouting: true },
		);
		const previousDir = getAgentDir();
		const previousRewriteFence = SessionManagerTestHooks.beforeRewriteFence;
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const rewriteEntered = Promise.withResolvers<void>();
		const releaseRewrite = Promise.withResolvers<void>();
		let paused = false;
		try {
			setAgentDir(harness.root);
			const jobId = await admit(harness, "autorouting-staged-delivery-proof", [
				{
					id: "A-first",
					description: "managed autorouting staged delivery proof",
					assignment: `${assignmentToken}: run the gated Bash command and emit its spill output.`,
					tier: "fast",
				},
			]);
			const job = harness.manager.getJob(jobId);
			if (!job) throw new Error("Expected the admitted autorouting Task job");
			let jobSettled = false;
			const observedJob = job.promise.then(
				() => {
					jobSettled = true;
				},
				() => {
					jobSettled = true;
				},
			);
			await waitForFile(readyPath);
			SessionManagerTestHooks.beforeRewriteFence = async () => {
				if (paused || !parent.hasPendingCwdMove()) return;
				paused = true;
				rewriteEntered.resolve();
				await releaseRewrite.promise;
			};
			const moving = parent.moveTo(harness.cwdB);
			await rewriteEntered.promise;
			expect(parent.hasPendingCwdMove()).toBe(true);
			await Bun.write(goPath, "go");
			await waitForFile(donePath);
			await Bun.sleep(25);
			expect(jobSettled).toBe(false);
			expect(await countFilesContaining(harness.root, spillMarker)).toBe(0);
			releaseRewrite.resolve();
			await expect(moving).resolves.toBeUndefined();
			await observedJob;
			expect(jobSettled).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdB);
			expect(parent.getSessionFile()).not.toBe(file);
			expect(recordFor(harness.manager, "A-first")?.status).toBe("completed");
			const artifacts = parent.getArtifactManager();
			if (!artifacts) throw new Error("Expected the destination managed artifact manager");
			expect(artifacts.getManagedStore()).toBeDefined();
			expect(await countArtifactFilesContaining(artifacts.dir, spillMarker)).toBeGreaterThan(0);
		} finally {
			releaseRewrite.resolve();
			await Bun.write(goPath, "go").catch(() => undefined);
			SessionManagerTestHooks.beforeRewriteFence = previousRewriteFence;
			setAgentDir(previousDir);
			await harness.dispose();
			await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
		}
	}, 60_000);

	it("preserves a managed child's release handle and independent replacement across the parent move lease boundary", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-task-move-lease-boundary-"));
		const cwdA = path.join(root, "workspace-a");
		const cwdB = path.join(root, "workspace-b");
		const cwdC = path.join(root, "workspace-c");
		const cwdD = path.join(root, "workspace-d");
		await Promise.all([cwdA, cwdB, cwdC, cwdD].map(dir => fs.mkdir(dir, { recursive: true })));
		const parent = SessionManager.create(cwdA, SessionManager.managedDestination(cwdA, root));
		let firstChild: SessionManager | undefined;
		let releasedChild: SessionManager | undefined;
		try {
			await parent.ensureOnDisk();
			const admittedOwner = parent.getSessionId();
			const admittedFile = parent.getSessionFile();
			if (!admittedFile) throw new Error("Expected a managed parent transcript");
			const originalArtifacts = parent.getArtifactManager();
			if (!originalArtifacts) throw new Error("Expected managed parent artifacts");
			await originalArtifacts.save("parent allocation", "fixture");
			const openChild = async (taskId: string, adopt: ArtifactManager) => {
				let retainedArtifacts = parent.getArtifactManager();
				if (!retainedArtifacts) throw new Error("Expected current parent artifacts");
				const persistence = createManagedTaskPersistence(retainedArtifacts, taskId, () => {
					const currentFile = parent.getSessionFile();
					if (
						parent.getSessionId() === admittedOwner &&
						currentFile &&
						path.basename(currentFile) === path.basename(admittedFile)
					) {
						const current = parent.getArtifactManager();
						if (!current) throw new Error("Expected the original owner's managed storage");
						retainedArtifacts = current;
					}
					return retainedArtifacts!;
				});
				const child = await persistence.openSession(cwdA);
				child.adoptArtifactManager(adopt);
				return child;
			};
			const flushChild = async (child: SessionManager, content: string, timestamp: number) => {
				child.appendMessage({ role: "user", content, timestamp });
				child.appendMessage(makeAssistantMessage());
				await child.flush();
			};
			firstChild = await openChild("0-lease-child", originalArtifacts);
			await flushChild(firstChild, "original lease boundary child", 1);
			const originalChildFile = firstChild.getSessionFile();
			if (!originalChildFile) throw new Error("Expected a managed child transcript");
			await parent.moveTo(cwdB);
			await flushChild(firstChild, "continued after parent relocation", 2);
			const parentAfterFirstMove = parent.getArtifactManager();
			if (!parentAfterFirstMove) throw new Error("Expected relocated parent artifacts");
			expect(parentAfterFirstMove).not.toBe(originalArtifacts);
			expect(firstChild.getSessionFile()).not.toBe(originalChildFile);
			expect(firstChild.getArtifactManager()).toBe(parentAfterFirstMove);
			// The host still releases with the original adopted handle even after the
			// parent rebound the shared store, and the child's save does not follow it.
			firstChild.releaseArtifactManager(originalArtifacts);
			expect(firstChild.isArtifactManagerAuthorized(parentAfterFirstMove)).toBe(false);
			const ownedAfterRelease = firstChild.getArtifactManager();
			if (!ownedAfterRelease) throw new Error("Expected child-owned artifacts after release");
			expect(ownedAfterRelease).not.toBe(parentAfterFirstMove);
			expect(firstChild.isArtifactManagerAuthorized(ownedAfterRelease)).toBe(true);
			const replacementDir = path.join(root, "child-replacement-store");
			await fs.mkdir(replacementDir, { recursive: true });
			const replacement = new ArtifactManager(replacementDir);
			firstChild.adoptArtifactManager(replacement);
			await parent.moveTo(cwdC);
			await flushChild(firstChild, "continued with independent replacement", 3);
			expect(firstChild.getArtifactManager()).toBe(replacement);
			expect(firstChild.isArtifactManagerAuthorized(replacement)).toBe(true);
			expect(firstChild.getArtifactManager()).not.toBe(parent.getArtifactManager());
			firstChild.releaseArtifactManager(replacement);
			expect(firstChild.isArtifactManagerAuthorized(replacement)).toBe(false);
			// A child that released before the move must not be re-adopted by the parent
			// relocation refresh.
			const currentParentArtifacts = parent.getArtifactManager();
			if (!currentParentArtifacts) throw new Error("Expected moved parent artifacts");
			releasedChild = await openChild("1-released-child", currentParentArtifacts);
			await flushChild(releasedChild, "released before parent relocation", 4);
			releasedChild.releaseArtifactManager(currentParentArtifacts);
			expect(releasedChild.isArtifactManagerAuthorized(currentParentArtifacts)).toBe(false);
			await parent.moveTo(cwdD);
			await flushChild(releasedChild, "continued after released relocation", 5);
			const finalParentArtifacts = parent.getArtifactManager();
			if (!finalParentArtifacts) throw new Error("Expected final parent artifacts");
			expect(releasedChild.isArtifactManagerAuthorized(finalParentArtifacts)).toBe(false);
			const releasedOwn = releasedChild.getArtifactManager();
			if (!releasedOwn) throw new Error("Expected child-owned artifacts after released relocation");
			expect(releasedOwn).not.toBe(finalParentArtifacts);
			expect(releasedChild.isArtifactManagerAuthorized(releasedOwn)).toBe(true);
		} finally {
			if (releasedChild) await releasedChild.close().catch(() => undefined);
			if (firstChild) await firstChild.close().catch(() => undefined);
			await parent.close().catch(() => undefined);
			await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
		}
	}, 30_000);

	it("serializes managed Task publication behind the move rewrite fence and publishes into the destination store", async () => {
		const publishReached = Promise.withResolvers<void>();
		const allowPublish = Promise.withResolvers<void>();
		const taskMarker = "managed-task-commit-marker-7f6b";
		const harness = await createHarness(async context => {
			const label = assignmentLabel(context);
			if (!label) return stopReply("Parent notification received.");
			return {
				content: [
					{
						type: "toolCall",
						id: `${label}-yield`,
						name: "yield",
						arguments: { result: { data: { completed: true, task: taskMarker } } },
					},
				],
				stopReason: "toolUse",
			};
		});
		const previousDir = getAgentDir();
		const previousRewriteFence = SessionManagerTestHooks.beforeRewriteFence;
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const rewriteEntered = Promise.withResolvers<void>();
		const releaseRewrite = Promise.withResolvers<void>();
		const originalPublish = ManagedTaskPersistence.prototype.publishOutput;
		const publishSpy = vi.spyOn(ManagedTaskPersistence.prototype, "publishOutput").mockImplementation(async function (
			this: ManagedTaskPersistence,
			rawOutput: string,
			metadata: Uint8Array,
		) {
			publishReached.resolve();
			await allowPublish.promise;
			return originalPublish.call(this, rawOutput, metadata);
		});
		let paused = false;
		try {
			setAgentDir(harness.root);
			const jobId = await admit(harness, "managed-task-move-commit", [task("A-first")]);
			await publishReached.promise;
			const running = recordFor(harness.manager, "A-first");
			if (!running) throw new Error("Expected the admitted managed Task record");
			const subagentId = running.subagentId;
			const job = harness.manager.getJob(jobId);
			if (!job) throw new Error("Expected the admitted managed Task job");
			let jobSettled = false;
			const observedJob = job.promise.then(() => {
				jobSettled = true;
			});
			SessionManagerTestHooks.beforeRewriteFence = async () => {
				if (paused || !parent.hasPendingCwdMove()) return;
				paused = true;
				rewriteEntered.resolve();
				await releaseRewrite.promise;
			};
			const moving = parent.moveTo(harness.cwdB);
			await rewriteEntered.promise;
			expect(parent.hasPendingCwdMove()).toBe(true);
			allowPublish.resolve();
			await Promise.resolve();
			await Promise.resolve();
			expect(jobSettled).toBe(false);
			expect(await countFilesNamed(harness.root, `${subagentId}.md.selector.json`)).toBe(0);
			releaseRewrite.resolve();
			await expect(moving).resolves.toBeUndefined();
			await observedJob;
			expect(jobSettled).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdB);
			expect(parent.getSessionFile()).not.toBe(file);
			const completed = recordFor(harness.manager, "A-first");
			expect(completed?.status).toBe("completed");
			const store = parent.getArtifactManager()?.getManagedStore();
			if (!store) throw new Error("Expected the destination managed store");
			expect(store.readExpected(`${subagentId}.md.selector.json`)).not.toBeNull();
			const read = harness.session.getToolByName("read");
			if (!read) throw new Error("Expected guarded SDK read tool");
			const persisted = await read.execute(`read-${subagentId}`, { path: `agent://${subagentId}` });
			const text = persisted.content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n");
			expect(text).toContain(taskMarker);
			expect(await countFilesNamed(harness.root, `${subagentId}.md.selector.json`)).toBe(1);
		} finally {
			allowPublish.resolve();
			releaseRewrite.resolve();
			publishSpy.mockRestore();
			SessionManagerTestHooks.beforeRewriteFence = previousRewriteFence;
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("serializes managed Task publication behind a failed move rewrite and publishes into the restored source store", async () => {
		const publishReached = Promise.withResolvers<void>();
		const allowPublish = Promise.withResolvers<void>();
		const taskMarker = "managed-task-rollback-marker-2c41";
		const harness = await createHarness(async context => {
			const label = assignmentLabel(context);
			if (!label) return stopReply("Parent notification received.");
			return {
				content: [
					{
						type: "toolCall",
						id: `${label}-yield`,
						name: "yield",
						arguments: { result: { data: { completed: true, task: taskMarker } } },
					},
				],
				stopReason: "toolUse",
			};
		});
		const previousDir = getAgentDir();
		const previousRewriteFence = SessionManagerTestHooks.beforeRewriteFence;
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const rewriteEntered = Promise.withResolvers<void>();
		const releaseRewrite = Promise.withResolvers<void>();
		const originalPublish = ManagedTaskPersistence.prototype.publishOutput;
		const publishSpy = vi.spyOn(ManagedTaskPersistence.prototype, "publishOutput").mockImplementation(async function (
			this: ManagedTaskPersistence,
			rawOutput: string,
			metadata: Uint8Array,
		) {
			publishReached.resolve();
			await allowPublish.promise;
			return originalPublish.call(this, rawOutput, metadata);
		});
		let paused = false;
		try {
			setAgentDir(harness.root);
			const jobId = await admit(harness, "managed-task-move-rollback", [task("A-first")]);
			await publishReached.promise;
			const running = recordFor(harness.manager, "A-first");
			if (!running) throw new Error("Expected the admitted managed Task record");
			const subagentId = running.subagentId;
			const job = harness.manager.getJob(jobId);
			if (!job) throw new Error("Expected the admitted managed Task job");
			let jobSettled = false;
			const observedJob = job.promise.then(() => {
				jobSettled = true;
			});
			SessionManagerTestHooks.beforeRewriteFence = async () => {
				if (paused || !parent.hasPendingCwdMove()) return;
				paused = true;
				rewriteEntered.resolve();
				await releaseRewrite.promise;
				throw new Error("managed task settlement rewrite rejected");
			};
			const moving = parent.moveTo(harness.cwdB);
			await rewriteEntered.promise;
			expect(parent.hasPendingCwdMove()).toBe(true);
			allowPublish.resolve();
			await Promise.resolve();
			await Promise.resolve();
			expect(jobSettled).toBe(false);
			expect(await countFilesNamed(harness.root, `${subagentId}.md.selector.json`)).toBe(0);
			releaseRewrite.resolve();
			await expect(moving).rejects.toThrow("managed task settlement rewrite rejected");
			await observedJob;
			expect(jobSettled).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			expect(parent.requiresMoveRecovery()).toBe(false);
			const completed = recordFor(harness.manager, "A-first");
			expect(completed?.status).toBe("completed");
			const store = parent.getArtifactManager()?.getManagedStore();
			if (!store) throw new Error("Expected the restored source managed store");
			expect(store.readExpected(`${subagentId}.md.selector.json`)).not.toBeNull();
			const read = harness.session.getToolByName("read");
			if (!read) throw new Error("Expected guarded SDK read tool");
			const persisted = await read.execute(`read-${subagentId}`, { path: `agent://${subagentId}` });
			const text = persisted.content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n");
			expect(text).toContain(taskMarker);
			expect(await countFilesNamed(harness.root, `${subagentId}.md.selector.json`)).toBe(1);
		} finally {
			allowPublish.resolve();
			releaseRewrite.resolve();
			publishSpy.mockRestore();
			SessionManagerTestHooks.beforeRewriteFence = previousRewriteFence;
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("enforces the artifact owner custody guard before the first await across store adoption and release", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const first = new ArtifactManager(path.join(harness.root, "custody-first"));
		const second = new ArtifactManager(path.join(harness.root, "custody-second"));
		const third = new ArtifactManager(path.join(harness.root, "custody-third"));
		try {
			setAgentDir(harness.root);
			parent.adoptArtifactManager(first);
			const releaseMarker = "custody-release-marker";
			const releaseSave = parent.saveArtifact(releaseMarker, "sdk");
			const releaseAllocation = parent.allocateArtifactPath("sdk");
			parent.releaseArtifactManager(first);
			for (const result of await Promise.allSettled([releaseSave, releaseAllocation])) {
				expect(result.status).toBe("rejected");
				if (result.status === "rejected")
					expect(result.reason.message).toContain("Session artifact continuation is no longer authorized.");
			}
			expect(await countFilesContaining(harness.root, releaseMarker)).toBe(0);

			parent.adoptArtifactManager(first);
			const adoptMarker = "custody-adopt-marker";
			const adoptSave = parent.saveArtifact(adoptMarker, "sdk");
			const adoptAllocation = parent.allocateArtifactPath("sdk");
			parent.adoptArtifactManager(second);
			for (const result of await Promise.allSettled([adoptSave, adoptAllocation])) {
				expect(result.status).toBe("rejected");
				if (result.status === "rejected")
					expect(result.reason.message).toContain("Session artifact continuation is no longer authorized.");
			}
			expect(await countFilesContaining(harness.root, adoptMarker)).toBe(0);

			const formatMarker = "custody-format-marker";
			const longResult = `${formatMarker}\n${"x".repeat(16_384)}`;
			const formatting = formatAsyncResultForFollowUp(parent, longResult, true);
			parent.adoptArtifactManager(third);
			const formatted = await formatting;
			expect(formatted).toContain("[Completion output storage unavailable; only the preview is available here.]");
			expect(formatted).not.toContain("artifact://");
			expect(await countFilesContaining(harness.root, formatMarker)).toBe(0);
		} finally {
			parent.releaseArtifactManager(first);
			parent.releaseArtifactManager(second);
			parent.releaseArtifactManager(third);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 30_000);

	it("rebinds an adopted managed store for read and write after a failed move physical rollback", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		let original: ArtifactManager | undefined;
		try {
			setAgentDir(harness.root);
			original = parent.getArtifactManager() ?? undefined;
			if (!original) throw new Error("Expected a managed artifact manager");
			if (!original.getManagedStore()) throw new Error("Expected managed adopted artifact authority");
			parent.adoptArtifactManager(original);
			const existingId = await parent.saveArtifact("retained read content", "sdk");
			if (!existingId) throw new Error("Expected a retained artifact before the failed move");
			SessionManagerTestHooks.beforeHeaderPatch = patch => {
				if (patch.cwd !== undefined) throw new Error("move physical metadata rejected");
			};
			try {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("move physical metadata rejected");
			} finally {
				SessionManagerTestHooks.beforeHeaderPatch = undefined;
			}
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			const rebound = parent.getArtifactManager();
			if (!rebound) throw new Error("Expected a rebound adopted manager");
			expect(rebound).not.toBe(original);
			expect(rebound.getManagedStore()).toBeDefined();
			expect(parent.isArtifactManagerAuthorized(rebound)).toBe(true);
			expect(parent.isArtifactManagerAuthorized(original)).toBe(false);
			expect(await parent.readArtifactText(existingId)).toBe("retained read content");
			const writtenId = await parent.saveArtifact("written after failed move physical", "sdk");
			if (!writtenId) throw new Error("Expected a new artifact after rollback");
			expect(await parent.readArtifactText(writtenId)).toBe("written after failed move physical");
			expect(await rebound.readRange(writtenId)).toBe("written after failed move physical");
			expect(await fs.readFile(file, "utf8")).toContain("session move execution fixture");
			parent.appendMessage({
				role: "user",
				content: "transcript after failed move metadata",
				timestamp: Date.now(),
			});
			await parent.flush();
			expect(await fs.readFile(file, "utf8")).toContain("transcript after failed move metadata");
			parent.releaseArtifactManager(original);
			expect(parent.isArtifactManagerAuthorized(rebound)).toBe(false);
			expect(parent.isArtifactManagerAuthorized(original)).toBe(false);
		} finally {
			if (original) parent.releaseArtifactManager(original);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("restores the transcript and rebinds an adopted store when destination artifact derivation fails", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		let original: ArtifactManager | undefined;
		try {
			setAgentDir(harness.root);
			original = parent.getArtifactManager() ?? undefined;
			if (!original) throw new Error("Expected a managed artifact manager");
			const originalManagedStore = original.getManagedStore();
			if (!originalManagedStore) throw new Error("Expected managed adopted artifact authority");
			parent.adoptArtifactManager(original);
			const existingId = await parent.saveArtifact("retained before derive failure", "sdk");
			if (!existingId) throw new Error("Expected a retained artifact before the failed move");
			const originalTranscript = await fs.readFile(file, "utf8");
			const sourceSessionDir = path.dirname(originalManagedStore.dir);
			const originalDerive = ManagedSessionDescendantStore.prototype.deriveSubtree;
			let destinationDeriveFailed = false;
			const deriveFailure = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "deriveSubtree")
				.mockImplementation(function (this: ManagedSessionDescendantStore, relativePath: string) {
					if (this.dir !== sourceSessionDir) {
						destinationDeriveFailed = true;
						throw new Error("destination artifact derive rejected");
					}
					return originalDerive.call(this, relativePath);
				});
			try {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("destination artifact derive rejected");
			} finally {
				deriveFailure.mockRestore();
			}
			expect(destinationDeriveFailed).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			expect(await fs.readFile(file, "utf8")).toBe(originalTranscript);
			const rebound = parent.getArtifactManager();
			if (!rebound) throw new Error("Expected a rebound adopted manager");
			expect(rebound).not.toBe(original);
			expect(rebound.getManagedStore()).toBeDefined();
			expect(parent.isArtifactManagerAuthorized(rebound)).toBe(true);
			expect(parent.isArtifactManagerAuthorized(original)).toBe(false);
			expect(await parent.readArtifactText(existingId)).toBe("retained before derive failure");
			const writtenId = await parent.saveArtifact("written after derive failure", "sdk");
			if (!writtenId) throw new Error("Expected a new artifact after rollback");
			expect(await parent.readArtifactText(writtenId)).toBe("written after derive failure");
			expect(await rebound.readRange(writtenId)).toBe("written after derive failure");
			parent.appendMessage({
				role: "user",
				content: "transcript after derive failure",
				timestamp: Date.now(),
			});
			await parent.flush();
			expect(await fs.readFile(file, "utf8")).toContain("transcript after derive failure");
			parent.releaseArtifactManager(original);
			expect(parent.isArtifactManagerAuthorized(rebound)).toBe(false);
			expect(parent.isArtifactManagerAuthorized(original)).toBe(false);
		} finally {
			if (original) parent.releaseArtifactManager(original);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("refuses consecutive managed moves after a foreign append and preserves the source", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		try {
			await fs.appendFile(
				file,
				`${JSON.stringify({ type: "message", id: "foreign-append", message: { role: "user", content: "foreign append", timestamp: 1 } })}\n`,
			);
			const expected = await fs.readFile(file, "utf8");
			for (let attempt = 0; attempt < 2; attempt++) {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("managed_append_identity_mismatch");
				expect(parent.getCwd()).toBe(harness.cwdA);
				expect(parent.getSessionFile()).toBe(file);
				expect(await fs.readFile(file, "utf8")).toBe(expected);
			}
		} finally {
			await harness.dispose();
		}
	}, 30_000);

	it("keeps a foreign title patch intact across managed move and title retries", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const previousName = parent.getSessionName();
		try {
			await fs.appendFile(
				file,
				`${JSON.stringify({ type: "header_patch", patch: { title: "Foreign title", titleSource: "user" } })}\n`,
			);
			const expected = await fs.readFile(file, "utf8");
			for (let attempt = 0; attempt < 2; attempt++) {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("managed_append_identity_mismatch");
				await expect(parent.setSessionName("Local title", "user")).rejects.toThrow(
					"managed_append_identity_mismatch",
				);
				expect(parent.getCwd()).toBe(harness.cwdA);
				expect(parent.getSessionFile()).toBe(file);
				expect(parent.getSessionName()).toBe(previousName);
				expect(await fs.readFile(file, "utf8")).toBe(expected);
			}
		} finally {
			await harness.dispose();
		}
	}, 30_000);

	it("preserves the source and keeps writing after a destination transcript collision", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		let original: ArtifactManager | undefined;
		try {
			setAgentDir(harness.root);
			original = parent.getArtifactManager() ?? undefined;
			if (!original) throw new Error("Expected a managed artifact manager");
			if (!original.getManagedStore()) throw new Error("Expected managed adopted artifact authority");
			parent.adoptArtifactManager(original);
			const existingId = await parent.saveArtifact("retained before destination collision", "sdk");
			if (!existingId) throw new Error("Expected a retained artifact before destination collision");
			const destination = SessionManager.managedDestination(await fs.realpath(harness.cwdB), harness.root);
			await fs.mkdir(destination.directory, { recursive: true, mode: 0o700 });
			const destinationFile = path.join(destination.directory, path.basename(file));
			const foreignDestination = "foreign destination transcript\n";
			await fs.writeFile(destinationFile, foreignDestination, { mode: 0o600 });
			const originalTranscript = await fs.readFile(file, "utf8");
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("destination_conflict");
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			expect(parent.requiresMoveRecovery()).toBe(false);
			expect(await fs.readFile(file, "utf8")).toBe(originalTranscript);
			expect(await fs.readFile(destinationFile, "utf8")).toBe(foreignDestination);
			expect(await parent.readArtifactText(existingId)).toBe("retained before destination collision");
			const writtenId = await parent.saveArtifact("written after destination collision", "sdk");
			if (!writtenId) throw new Error("Expected a new artifact after destination collision");
			expect(await parent.readArtifactText(writtenId)).toBe("written after destination collision");
			const write = harness.session.getToolForExecution("write");
			if (!write) throw new Error("Expected public write tool");
			await write.execute("collision-write", {
				path: "post-collision.txt",
				content: "post collision\n",
			});
			expect(await fs.readFile(path.join(harness.cwdA, "post-collision.txt"), "utf8")).toBe("post collision\n");
			parent.appendMessage({
				role: "user",
				content: "transcript after destination collision",
				timestamp: Date.now(),
			});
			await parent.flush();
			expect(await fs.readFile(file, "utf8")).toContain("transcript after destination collision");
		} finally {
			if (original) parent.releaseArtifactManager(original);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("keeps the source writable when source artifact capture fails before publication", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		let original: ArtifactManager | undefined;
		try {
			setAgentDir(harness.root);
			original = parent.getArtifactManager() ?? undefined;
			if (!original) throw new Error("Expected a managed artifact manager");
			const originalManagedStore = original.getManagedStore();
			if (!originalManagedStore) throw new Error("Expected managed adopted artifact authority");
			parent.adoptArtifactManager(original);
			const existingId = await parent.saveArtifact("retained before capture failure", "sdk");
			if (!existingId) throw new Error("Expected a retained artifact before capture failure");
			const originalTranscript = await fs.readFile(file, "utf8");
			const sourceSessionDir = path.dirname(originalManagedStore.dir);
			const originalCapture = ManagedSessionDescendantStore.prototype.captureTree;
			let failed = false;
			const captureSpy = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "captureTree")
				.mockImplementation(function (this: ManagedSessionDescendantStore, relativePath: string) {
					if (!failed && this.dir === sourceSessionDir) {
						failed = true;
						throw new Error("source artifact capture failed");
					}
					return originalCapture.call(this, relativePath);
				});
			try {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("source artifact capture failed");
			} finally {
				captureSpy.mockRestore();
			}
			expect(failed).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			expect(parent.requiresMoveRecovery()).toBe(false);
			expect(await fs.readFile(file, "utf8")).toBe(originalTranscript);
			expect(await parent.readArtifactText(existingId)).toBe("retained before capture failure");
			const writtenId = await parent.saveArtifact("written after capture failure", "sdk");
			if (!writtenId) throw new Error("Expected a new artifact after capture failure");
			expect(await parent.readArtifactText(writtenId)).toBe("written after capture failure");
		} finally {
			if (original) parent.releaseArtifactManager(original);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("preserves a recreated source tree and rejects move_session when restore cannot be proven", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const sourceArtifactsDir = file.slice(0, -6);
		const foreignText = "foreign recreated source artifact\n";
		let original: ArtifactManager | undefined;
		try {
			setAgentDir(harness.root);
			original = parent.getArtifactManager() ?? undefined;
			if (!original) throw new Error("Expected a managed artifact manager");
			if (!original.getManagedStore()) throw new Error("Expected managed adopted artifact authority");
			parent.adoptArtifactManager(original);
			const existingId = await parent.saveArtifact("retained before failed restore", "sdk");
			if (!existingId) throw new Error("Expected a retained artifact before the failed restore");
			let patchReached = false;
			SessionManagerTestHooks.beforeHeaderPatch = async patch => {
				if (patch.cwd === undefined) return;
				patchReached = true;
				await fs.mkdir(sourceArtifactsDir, { recursive: true, mode: 0o700 });
				await fs.writeFile(path.join(sourceArtifactsDir, "foreign.txt"), foreignText, { mode: 0o600 });
				throw new Error("move header rejected after source recreation");
			};
			const move = harness.session.getToolForExecution("move_session");
			if (!move) throw new Error("Expected public move_session");
			try {
				await expect(move.execute("move-header-reject", { path: "workspace-b" })).rejects.toThrow(
					"Failed to rollback managed move: managed_move_source_artifacts_changed",
				);
			} finally {
				SessionManagerTestHooks.beforeHeaderPatch = undefined;
			}
			expect(patchReached).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdA);
			const retainedFile = parent.getSessionFile();
			if (!retainedFile) throw new Error("Expected a retained destination transcript file");
			expect(retainedFile).not.toBe(file);
			expect(await fs.readFile(path.join(sourceArtifactsDir, "foreign.txt"), "utf8")).toBe(foreignText);
			expect(await fs.readFile(retainedFile, "utf8")).toContain("session move execution fixture");
			expect(parent.requiresMoveRecovery()).toBe(true);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("session_move_recovery_required");
			await expect(parent.saveArtifact("unexpected write", "sdk")).rejects.toThrow("session_move_recovery_required");
			const destinationArtifacts = retainedFile.slice(0, -".jsonl".length);
			const payload = (await fs.readdir(destinationArtifacts)).find(name => name.startsWith(`${existingId}.`));
			if (!payload) throw new Error("Expected retained destination payload");
			expect(await Bun.file(path.join(destinationArtifacts, payload)).text()).toBe("retained before failed restore");
			const journal = path.join(
				sessionRuntimeDir(harness.cwdB, parent.getSessionId()),
				"runtime-state-rescope.json",
			);
			expect(await pathExists(journal)).toBe(true);
		} finally {
			SessionManagerTestHooks.beforeHeaderPatch = undefined;
			if (original) parent.releaseArtifactManager(original);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("blocks new write tools and waiting read leases under recovery admission", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const sourceArtifactsDir = file.slice(0, -6);
		let patchReached = false;
		try {
			SessionManagerTestHooks.beforeHeaderPatch = async patch => {
				if (patch.cwd === undefined) return;
				patchReached = true;
				await fs.mkdir(sourceArtifactsDir, { recursive: true, mode: 0o700 });
				await fs.writeFile(path.join(sourceArtifactsDir, "foreign.txt"), "foreign recreated source artifact\n", {
					mode: 0o600,
				});
				throw new Error("move header rejected under recovery admission");
			};
			const movingOutcome = parent.moveTo(harness.cwdB).then(
				() => ({ status: "fulfilled" as const, message: "" }),
				error => ({ status: "rejected" as const, message: String(error) }),
			);
			let waitingReadRan = false;
			const waitingReadOutcome = parent
				.runWithCwdReadLease(async () => {
					waitingReadRan = true;
				})
				.then(
					() => ({ status: "fulfilled" as const, message: "" }),
					error => ({ status: "rejected" as const, message: String(error) }),
				);
			const [moveOutcome, readOutcome] = await Promise.all([movingOutcome, waitingReadOutcome]);
			expect(moveOutcome.status).toBe("rejected");
			expect(moveOutcome.message).toContain(
				"Failed to rollback managed move: managed_move_source_artifacts_changed",
			);
			expect(readOutcome.status).toBe("rejected");
			expect(readOutcome.message).toContain("session_move_recovery_required");
			expect(patchReached).toBe(true);
			expect(parent.requiresMoveRecovery()).toBe(true);
			expect(waitingReadRan).toBe(false);
			await expect(parent.runWithCwdReadLease(async () => {})).rejects.toThrow("session_move_recovery_required");
			const write = harness.session.getToolForExecution("write");
			if (!write) throw new Error("Expected public write tool");
			await expect(
				write.execute("recovery-admission-write", {
					path: "recovery-admission-write.txt",
					content: "must not be written\n",
				}),
			).rejects.toThrow();
			expect(await pathExists(path.join(harness.cwdA, "recovery-admission-write.txt"))).toBe(false);
		} finally {
			SessionManagerTestHooks.beforeHeaderPatch = undefined;
			await harness.dispose();
		}
	}, 60_000);

	it.skipIf(process.platform !== "linux")(
		"rolls back the physical move when move lease rebinding rejects an insecure adopted root",
		async () => {
			const harness = await createHarness(async () => stopReply("unused"), "explicit");
			const previousDir = getAgentDir();
			const parent = harness.session.sessionManager;
			const file = parent.getSessionFile();
			if (!file) throw new Error("Expected an explicit transcript file");
			const artifactsDir = file.slice(0, -6);
			await fs.mkdir(artifactsDir, { recursive: true });
			await Bun.write(path.join(artifactsDir, "kept.txt"), "kept\n");
			const store = new ArtifactManager(artifactsDir);
			try {
				setAgentDir(harness.root);
				parent.adoptArtifactManager(store);
				await fs.chmod(artifactsDir, 0o755);
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("mode_mismatch");
				expect(parent.getCwd()).toBe(harness.cwdA);
				expect(parent.getSessionFile()).toBe(file);
				expect(parent.isArtifactManagerAuthorized(store)).toBe(true);
				expect(await Bun.file(path.join(artifactsDir, "kept.txt")).text()).toBe("kept\n");
			} finally {
				parent.releaseArtifactManager(store);
				setAgentDir(previousDir);
				await harness.dispose();
			}
		},
		60_000,
	);

	it("move settlement aborts once and fences an explicit-to-managed identity confirmation failure", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected an explicit transcript file");
		const aborts: unknown[] = [];
		const afterMoves: unknown[] = [];
		const removeAbort = parent.registerMoveAbortListener(move => {
			aborts.push(move);
		});
		const removeAfter = parent.registerAfterMoveListener(move => {
			afterMoves.push(move);
		});
		const originalDescriptor = ManagedSessionDescendantStore.prototype.descriptorExpected;
		let descriptorFailureReached = false;
		try {
			setAgentDir(harness.root);
			const descriptorFailure = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "descriptorExpected")
				.mockImplementation(function (this: ManagedSessionDescendantStore, relativePath: string) {
					if (relativePath === path.basename(file)) {
						descriptorFailureReached = true;
						throw new Error("explicit destination identity descriptor rejected");
					}
					return originalDescriptor.call(this, relativePath);
				});
			try {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow(
					"explicit destination identity descriptor rejected",
				);
			} finally {
				descriptorFailure.mockRestore();
			}
			expect(descriptorFailureReached).toBe(true);
			expect(aborts).toHaveLength(1);
			expect(afterMoves).toHaveLength(0);
			expect(parent.requiresMoveRecovery()).toBe(true);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("session_move_recovery_required");
			const move = harness.session.getToolForExecution("move_session");
			if (!move) throw new Error("Expected public move_session");
			await expect(move.execute("reentry-after-identity-failure", { path: "workspace-b" })).rejects.toThrow(
				"session_move_recovery_required",
			);
			expect(aborts).toHaveLength(1);
			expect(afterMoves).toHaveLength(0);
		} finally {
			removeAbort();
			removeAfter();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("move settlement aborts once and fences a copied-back adopted store rebind failure after header rejection", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "managed");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		let original: ArtifactManager | undefined;
		const aborts: unknown[] = [];
		const afterMoves: unknown[] = [];
		let removeAbort: (() => void) | undefined;
		let removeAfter: (() => void) | undefined;
		try {
			setAgentDir(harness.root);
			original = parent.getArtifactManager() ?? undefined;
			if (!original) throw new Error("Expected a managed artifact manager");
			const originalManagedStore = original.getManagedStore();
			if (!originalManagedStore) throw new Error("Expected managed adopted artifact authority");
			parent.adoptArtifactManager(original);
			const existingId = await parent.saveArtifact("retained before copied-back rebind failure", "sdk");
			if (!existingId) throw new Error("Expected a retained artifact before the failed move");
			const sourceSessionDir = path.dirname(originalManagedStore.dir);
			let headerPatchReached = false;
			let rebindFailureReached = false;
			SessionManagerTestHooks.beforeHeaderPatch = patch => {
				if (patch.cwd === undefined) return;
				headerPatchReached = true;
				throw new Error("managed header rejected before copied-back rebind");
			};
			const originalDerive = ManagedSessionDescendantStore.prototype.deriveSubtree;
			const rebindFailure = vi
				.spyOn(ManagedSessionDescendantStore.prototype, "deriveSubtree")
				.mockImplementation(function (this: ManagedSessionDescendantStore, relativePath: string) {
					if (headerPatchReached && this.dir === sourceSessionDir) {
						rebindFailureReached = true;
						throw new Error("adopted source rebind rejected");
					}
					return originalDerive.call(this, relativePath);
				});
			removeAbort = parent.registerMoveAbortListener(move => {
				aborts.push(move);
			});
			removeAfter = parent.registerAfterMoveListener(move => {
				afterMoves.push(move);
			});
			try {
				await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("adopted source rebind rejected");
			} finally {
				rebindFailure.mockRestore();
				SessionManagerTestHooks.beforeHeaderPatch = undefined;
			}
			expect(headerPatchReached).toBe(true);
			expect(rebindFailureReached).toBe(true);
			expect(aborts).toHaveLength(1);
			expect(afterMoves).toHaveLength(0);
			expect(parent.requiresMoveRecovery()).toBe(true);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("session_move_recovery_required");
			const move = harness.session.getToolForExecution("move_session");
			if (!move) throw new Error("Expected public move_session");
			await expect(move.execute("reentry-after-rebind-failure", { path: "workspace-b" })).rejects.toThrow(
				"session_move_recovery_required",
			);
			expect(aborts).toHaveLength(1);
			expect(afterMoves).toHaveLength(0);
		} finally {
			SessionManagerTestHooks.beforeHeaderPatch = undefined;
			removeAbort?.();
			removeAfter?.();
			if (original) parent.releaseArtifactManager(original);
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("explicit move fsync failure after rename restores the source before owner renewal", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected an explicit transcript file");
		const original = await fs.readFile(file, "utf8");
		const renamed: string[] = [];
		let syncCalls = 0;
		try {
			setAgentDir(harness.root);
			const oldControls = getSessionClientControls(harness.session);
			SessionManagerTestHooks.afterSessionMoveRename = (_source, destination) => {
				renamed.push(destination);
			};
			SessionManagerTestHooks.beforeSessionMoveDirectorySync = () => {
				syncCalls += 1;
				if (syncCalls === 1) throw new Error("injected post-rename fsync failure");
			};
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("injected post-rename fsync failure");
			SessionManagerTestHooks.afterSessionMoveRename = undefined;
			SessionManagerTestHooks.beforeSessionMoveDirectorySync = undefined;
			expect(renamed).toHaveLength(2);
			expect(await pathExists(renamed[0]!)).toBe(false);
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			expect(parent.requiresMoveRecovery()).toBe(false);
			expect(await fs.readFile(file, "utf8")).toBe(original);
			expect(oldControls.retired).toBe(true);
			expect(getSessionClientControls(harness.session).retired).toBe(false);
			await parent.moveTo(harness.cwdB);
			expect(parent.getCwd()).toBe(harness.cwdB);
		} finally {
			SessionManagerTestHooks.afterSessionMoveRename = undefined;
			SessionManagerTestHooks.beforeSessionMoveDirectorySync = undefined;
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("explicit move identity mismatch after rename preserves the recovery journal and rejects owner renewal", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected an explicit transcript file");
		const aborts: unknown[] = [];
		const afterMoves: unknown[] = [];
		const removeAbort = parent.registerMoveAbortListener(move => {
			aborts.push(move);
		});
		const removeAfter = parent.registerAfterMoveListener(move => {
			afterMoves.push(move);
		});
		let renamedDestination: string | undefined;
		try {
			setAgentDir(harness.root);
			const oldControls = getSessionClientControls(harness.session);
			SessionManagerTestHooks.afterSessionMoveRename = async (_source, destination) => {
				if (renamedDestination) return;
				renamedDestination = destination;
				await fs.writeFile(destination, "foreign replacement after rename\n", { mode: 0o600 });
			};
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow(
				"Atomic session rename did not preserve the captured source identity",
			);
			if (!renamedDestination) throw new Error("Expected the post-rename destination");
			expect(await pathExists(file)).toBe(false);
			expect(await fs.readFile(renamedDestination, "utf8")).toBe("foreign replacement after rename\n");
			expect(aborts).toHaveLength(1);
			expect(afterMoves).toHaveLength(0);
			expect(parent.requiresMoveRecovery()).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			expect(oldControls.retired).toBe(true);
			expect(() => getSessionClientControls(harness.session)).toThrow(
				expect.objectContaining({ code: "resource_gone" }),
			);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("session_move_recovery_required");
			const journal = path.join(
				sessionRuntimeDir(harness.cwdB, parent.getSessionId()),
				"runtime-state-rescope.json",
			);
			expect(await pathExists(journal)).toBe(true);
		} finally {
			SessionManagerTestHooks.afterSessionMoveRename = undefined;
			removeAbort();
			removeAfter();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("explicit move post-rename effect capture refuses a replaced destination transcript during rollback", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected an explicit transcript file");
		const aborts: unknown[] = [];
		const afterMoves: unknown[] = [];
		const removeAbort = parent.registerMoveAbortListener(move => {
			aborts.push(move);
		});
		const removeAfter = parent.registerAfterMoveListener(move => {
			afterMoves.push(move);
		});
		let renamedDestination: string | undefined;
		let replaced = false;
		const foreignTranscript = "foreign replacement after verified effect capture\n";
		try {
			setAgentDir(harness.root);
			SessionManagerTestHooks.afterSessionMoveRename = (_source, destination) => {
				renamedDestination ??= destination;
			};
			SessionManagerTestHooks.beforeSessionMoveDirectorySync = async () => {
				if (replaced || !renamedDestination) return;
				replaced = true;
				const replacement = `${renamedDestination}.replacement`;
				await fs.writeFile(replacement, foreignTranscript, { mode: 0o600 });
				await fs.rename(replacement, renamedDestination);
				throw new Error("injected post-rename effect failure");
			};
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("Failed to rollback move:");
			SessionManagerTestHooks.afterSessionMoveRename = undefined;
			SessionManagerTestHooks.beforeSessionMoveDirectorySync = undefined;
			if (!renamedDestination) throw new Error("Expected the post-rename destination");
			expect(replaced).toBe(true);
			expect(await pathExists(file)).toBe(false);
			expect(await fs.readFile(renamedDestination, "utf8")).toBe(foreignTranscript);
			expect(aborts).toHaveLength(1);
			expect(afterMoves).toHaveLength(0);
			expect(parent.requiresMoveRecovery()).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdA);
			expect(parent.getSessionFile()).toBe(file);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("session_move_recovery_required");
			expect(aborts).toHaveLength(1);
			expect(afterMoves).toHaveLength(0);
			const journal = path.join(
				sessionRuntimeDir(harness.cwdB, parent.getSessionId()),
				"runtime-state-rescope.json",
			);
			expect(await pathExists(journal)).toBe(true);
		} finally {
			SessionManagerTestHooks.afterSessionMoveRename = undefined;
			SessionManagerTestHooks.beforeSessionMoveDirectorySync = undefined;
			removeAbort();
			removeAfter();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("explicit move post-rename effect capture refuses a replaced destination artifact tree during rollback", async () => {
		const harness = await createHarness(async () => stopReply("unused"), "explicit");
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected an explicit transcript file");
		const sourceArtifactsDir = file.slice(0, -6);
		await fs.mkdir(sourceArtifactsDir, { recursive: true });
		await fs.writeFile(path.join(sourceArtifactsDir, "kept.txt"), "kept before move\n", { mode: 0o600 });
		const aborts: unknown[] = [];
		const afterMoves: unknown[] = [];
		const removeAbort = parent.registerMoveAbortListener(move => {
			aborts.push(move);
		});
		const removeAfter = parent.registerAfterMoveListener(move => {
			afterMoves.push(move);
		});
		let artifactDestination: string | undefined;
		let movedAwayDestination: string | undefined;
		let replaced = false;
		const foreignArtifact = "foreign replacement after verified artifact effect capture\n";
		try {
			setAgentDir(harness.root);
			SessionManagerTestHooks.afterSessionMoveRename = (source, destination) => {
				if (source === file) return;
				artifactDestination ??= destination;
			};
			SessionManagerTestHooks.beforeSessionMoveDirectorySync = async directory => {
				if (replaced || !artifactDestination) return;
				if (directory !== path.dirname(artifactDestination)) return;
				replaced = true;
				movedAwayDestination = `${artifactDestination}.moved-away`;
				await fs.rename(artifactDestination, movedAwayDestination);
				await fs.mkdir(artifactDestination, { mode: 0o700 });
				await fs.writeFile(path.join(artifactDestination, "foreign.txt"), foreignArtifact, { mode: 0o600 });
				throw new Error("injected post-rename artifact effect failure");
			};
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("Failed to rollback move:");
			SessionManagerTestHooks.afterSessionMoveRename = undefined;
			SessionManagerTestHooks.beforeSessionMoveDirectorySync = undefined;
			if (!artifactDestination || !movedAwayDestination)
				throw new Error("Expected the post-rename artifact destination");
			expect(replaced).toBe(true);
			expect(await pathExists(sourceArtifactsDir)).toBe(false);
			expect(await fs.readFile(path.join(artifactDestination, "foreign.txt"), "utf8")).toBe(foreignArtifact);
			expect(await fs.readFile(path.join(movedAwayDestination, "kept.txt"), "utf8")).toBe("kept before move\n");
			expect(aborts).toHaveLength(1);
			expect(afterMoves).toHaveLength(0);
			expect(parent.requiresMoveRecovery()).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdA);
			await expect(parent.moveTo(harness.cwdB)).rejects.toThrow("session_move_recovery_required");
			expect(aborts).toHaveLength(1);
			expect(afterMoves).toHaveLength(0);
			const journal = path.join(
				sessionRuntimeDir(harness.cwdB, parent.getSessionId()),
				"runtime-state-rescope.json",
			);
			expect(await pathExists(journal)).toBe(true);
		} finally {
			SessionManagerTestHooks.afterSessionMoveRename = undefined;
			SessionManagerTestHooks.beforeSessionMoveDirectorySync = undefined;
			removeAbort();
			removeAfter();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("publishes a managed review report_finding effect receipt into the destination store across move", async () => {
		const findingMarker = "review-findings-effect-receipt-marker-91ac";
		const finding = {
			title: "[P1] Managed move review finding",
			body: findingMarker,
			priority: "P1",
			confidence: 0.92,
			file_path: "src/task/executor.ts",
			line_start: 10,
			line_end: 12,
		};
		let reportCalls = 0;
		const harness = await createHarness(async context => {
			const label = assignmentLabel(context);
			if (!label) return stopReply("Parent notification received.");
			reportCalls += 1;
			if (reportCalls === 1) {
				return {
					content: [
						{
							type: "toolCall",
							id: `${label}-report-finding`,
							name: "report_finding",
							arguments: finding,
						},
					],
					stopReason: "toolUse",
				};
			}
			return yieldCall(label);
		});
		const previousDir = getAgentDir();
		const previousRewriteFence = SessionManagerTestHooks.beforeRewriteFence;
		const parent = harness.session.sessionManager;
		const file = parent.getSessionFile();
		if (!file) throw new Error("Expected a managed transcript file");
		const findingsPublishReached = Promise.withResolvers<void>();
		const allowFindingsPublish = Promise.withResolvers<void>();
		const rewriteEntered = Promise.withResolvers<void>();
		const releaseRewrite = Promise.withResolvers<void>();
		const originalPublishFindings = ManagedTaskPersistence.prototype.publishReviewFindings;
		const publishFindingsSpy = vi
			.spyOn(ManagedTaskPersistence.prototype, "publishReviewFindings")
			.mockImplementation(async function (
				this: ManagedTaskPersistence,
				findings: Parameters<ManagedTaskPersistence["publishReviewFindings"]>[0],
			) {
				findingsPublishReached.resolve();
				await allowFindingsPublish.promise;
				return originalPublishFindings.call(this, findings);
			});
		let paused = false;
		try {
			setAgentDir(harness.root);
			const jobId = await admit(harness, "managed-review-findings-move", [task("A-first")], "critic");
			await awaitExecutionBoundary(harness, jobId, findingsPublishReached.promise);
			const running = recordFor(harness.manager, "A-first");
			if (!running) throw new Error("Expected the admitted managed review Task record");
			const subagentId = running.subagentId;
			const job = harness.manager.getJob(jobId);
			if (!job) throw new Error("Expected the admitted managed review Task job");
			let jobSettled = false;
			const observedJob = job.promise.then(() => {
				jobSettled = true;
			});
			SessionManagerTestHooks.beforeRewriteFence = async () => {
				if (paused || !parent.hasPendingCwdMove()) return;
				paused = true;
				rewriteEntered.resolve();
				await releaseRewrite.promise;
			};
			const moving = parent.moveTo(harness.cwdB);
			await rewriteEntered.promise;
			expect(parent.hasPendingCwdMove()).toBe(true);
			allowFindingsPublish.resolve();
			await Promise.resolve();
			await Promise.resolve();
			expect(jobSettled).toBe(false);
			expect(await countFilesEndingWith(harness.root, ".review-findings.log")).toBe(0);
			releaseRewrite.resolve();
			await expect(moving).resolves.toBeUndefined();
			await observedJob;
			expect(jobSettled).toBe(true);
			expect(parent.getCwd()).toBe(harness.cwdB);
			expect(parent.getSessionFile()).not.toBe(file);
			const completed = recordFor(harness.manager, "A-first");
			expect(completed?.status).toBe("completed");
			const store = parent.getArtifactManager()?.getManagedStore();
			if (!store) throw new Error("Expected the destination managed store");
			const findingsEntry = store
				.captureTree("")
				.entries.find(entry => entry.kind === "file" && entry.relativePath.endsWith(".review-findings.log"));
			if (!findingsEntry) throw new Error("Expected review findings artifact in the destination managed store");
			const artifactId = path.basename(findingsEntry.relativePath).slice(0, -".review-findings.log".length);
			const stored = store.readExpected(findingsEntry.relativePath);
			if (!stored) throw new Error("Expected stored review findings bytes");
			expect(JSON.parse(stored.bytes.toString("utf8"))).toEqual({
				version: 1,
				kind: "review-findings",
				taskId: subagentId,
				findingCount: 1,
				findings: [finding],
			});
			const read = harness.session.getToolByName("read");
			if (!read) throw new Error("Expected guarded SDK read tool");
			const persisted = await read.execute(`read-review-findings-${artifactId}`, {
				path: `artifact://${artifactId}`,
			});
			const text = persisted.content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n");
			expect(text).toContain(findingMarker);
			expect(await countFilesEndingWith(harness.root, ".review-findings.log")).toBe(1);
		} finally {
			allowFindingsPublish.resolve();
			releaseRewrite.resolve();
			publishFindingsSpy.mockRestore();
			SessionManagerTestHooks.beforeRewriteFence = previousRewriteFence;
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("managed review findings dispatch evidence rechecks owner after finalization queue before save publication", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-review-dispatch-managed-"));
		const artifactsDir = path.join(root, "managed-artifacts");
		const manager = new ArtifactManager(new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifactsDir));
		let replacement: ArtifactManager | undefined;
		const getArtifacts = () => replacement ?? manager;
		const publication = (async (_content: string, _toolType: string) => undefined) as SessionArtifactPublication;
		publication.withPublication = async <T>(operation: () => Promise<T>): Promise<T> => {
			if (replacement) throw new Error("Session artifact continuation is no longer authorized.");
			return await operation();
		};
		const blocker = createManagedTaskPersistence(manager, "0-Blocker", getArtifacts, () => publication);
		const target = createManagedTaskPersistence(manager, "1-Target", getArtifacts, () => publication);
		const saveEntered = Promise.withResolvers<void>();
		const releaseSave = Promise.withResolvers<void>();
		const targetDisposeEntered = Promise.withResolvers<void>();
		const releaseTargetDispose = Promise.withResolvers<void>();
		const realSave = ArtifactManager.prototype.save;
		let saveCalls = 0;
		const saveSpy = vi.spyOn(ArtifactManager.prototype, "save").mockImplementation(async function (
			this: ArtifactManager,
			...args: Parameters<ArtifactManager["save"]>
		) {
			saveCalls += 1;
			if (saveCalls === 1) {
				saveEntered.resolve();
				await releaseSave.promise;
			}
			return realSave.apply(this, args);
		});
		const createSpy = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValueOnce(
			reviewEvidenceSessionResult(
				createReviewEvidenceSession([reviewEvidenceFinding("managed-target-marker")], {
					onDispose: () => targetDisposeEntered.resolve(),
					disposeRelease: releaseTargetDispose.promise,
				}),
			),
		);
		try {
			const blockerPromise = blocker.publishReviewFindings([reviewEvidenceFinding("managed-blocker-marker")]);
			await saveEntered.promise;
			const targetPromise = runSubprocess({
				...reviewEvidenceBaseOptions("1-Target", root, 1),
				artifactsDir,
				managedPersistence: target,
			});
			await targetDisposeEntered.promise;
			releaseTargetDispose.resolve();
			await drainReviewEvidenceMicrotasks();
			expect(saveCalls).toBe(1);
			replacement = new ArtifactManager(path.join(root, "replacement-artifacts"));
			releaseSave.resolve();
			await expect(blockerPromise).rejects.toThrow("Managed Task publication owner changed");
			const targetResult = await targetPromise;
			expect(targetResult.exitCode).toBe(1);
			expect(targetResult.stderr).toContain(REVIEW_FINDINGS_FAILURE);
			expect(targetResult.reviewFindingsRef).toBeUndefined();
			expect(saveCalls).toBe(1);
			expect(await countFilesEndingWith(root, ".review-findings.log")).toBe(0);
		} finally {
			releaseTargetDispose.resolve();
			releaseSave.resolve();
			saveSpy.mockRestore();
			createSpy.mockRestore();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it("explicit review findings dispatch evidence rechecks owner after finalization queue before save publication", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-review-dispatch-explicit-"));
		const manager = new ArtifactManager(path.join(root, "artifacts"));
		let ownerRevoked = false;
		const assertOwner = () => {
			if (ownerRevoked) throw new Error("Tool session owner changed");
		};
		const saveEntered = Promise.withResolvers<void>();
		const releaseSave = Promise.withResolvers<void>();
		const targetDisposeEntered = Promise.withResolvers<void>();
		const releaseTargetDispose = Promise.withResolvers<void>();
		const realSave = ArtifactManager.prototype.save;
		let saveCalls = 0;
		const saveSpy = vi.spyOn(ArtifactManager.prototype, "save").mockImplementation(async function (
			this: ArtifactManager,
			...args: Parameters<ArtifactManager["save"]>
		) {
			saveCalls += 1;
			if (saveCalls === 1) {
				saveEntered.resolve();
				await releaseSave.promise;
			}
			return realSave.apply(this, args);
		});
		const createSpy = vi
			.spyOn(sdkModule, "createAgentSession")
			.mockResolvedValueOnce(
				reviewEvidenceSessionResult(
					createReviewEvidenceSession([reviewEvidenceFinding("explicit-blocker-marker")]),
				),
			)
			.mockResolvedValueOnce(
				reviewEvidenceSessionResult(
					createReviewEvidenceSession([reviewEvidenceFinding("explicit-target-marker")], {
						onDispose: () => targetDisposeEntered.resolve(),
						disposeRelease: releaseTargetDispose.promise,
					}),
				),
			);
		try {
			const blockerPromise = runSubprocess({
				...reviewEvidenceBaseOptions("0-Blocker", root, 0),
				parentArtifactManager: manager,
				assertOwner,
			});
			await saveEntered.promise;
			const targetPromise = runSubprocess({
				...reviewEvidenceBaseOptions("1-Target", root, 1),
				parentArtifactManager: manager,
				assertOwner,
			});
			await targetDisposeEntered.promise;
			releaseTargetDispose.resolve();
			await drainReviewEvidenceMicrotasks();
			expect(saveCalls).toBe(1);
			ownerRevoked = true;
			releaseSave.resolve();
			const [blockerResult, targetResult] = await Promise.all([blockerPromise, targetPromise]);
			expect(blockerResult.exitCode).toBe(1);
			expect(blockerResult.stderr).toContain(REVIEW_FINDINGS_FAILURE);
			expect(blockerResult.reviewFindingsRef).toBeUndefined();
			expect(targetResult.exitCode).toBe(1);
			expect(targetResult.stderr).toContain(REVIEW_FINDINGS_FAILURE);
			expect(targetResult.reviewFindingsRef).toBeUndefined();
			expect(saveCalls).toBe(1);
			expect(await countFilesEndingWith(root, ".review-findings.log")).toBe(0);
		} finally {
			releaseTargetDispose.resolve();
			releaseSave.resolve();
			saveSpy.mockRestore();
			createSpy.mockRestore();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it("custody proof: rolls back a staged promotion when the parent store is replaced during publication", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-custody-staged-before-commit-"));
		const artifactsDir = path.join(root, "artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifactsDir);
		const parent = new ArtifactManager(store);
		const finalSession = path.join(artifactsDir, "0-custody-child.jsonl");
		const marker = "custody-before-promotion-marker";
		let currentParent = parent;
		const replacementDir = path.join(root, "replacement-artifacts");
		await fs.mkdir(replacementDir, { recursive: true });
		const replacement = new ArtifactManager(replacementDir);
		let child: SessionManager | undefined;
		const previousRewriteFence = SessionManagerTestHooks.beforeRewriteFence;
		let swapped = false;
		try {
			child = await SessionManager.stagedNestedManaged(
				finalSession,
				SessionManager.nestedManagedDestination(store, artifactsDir),
				store,
				undefined,
				"custody-before",
				undefined,
				root,
				parent,
				() => currentParent,
			);
			const id = await child.saveArtifact(marker, "tool");
			if (!id) throw new Error("Expected staged artifact");
			child.appendSessionInit({ systemPrompt: "custody", task: `artifact://${id}`, tools: [] });
			SessionManagerTestHooks.beforeRewriteFence = async () => {
				if (swapped) return;
				swapped = true;
				currentParent = replacement;
			};
			await expect(child.commitStaged({ deferArtifactFinalize: true })).rejects.toThrow(
				"managed_transcript_relocation_parent_authority_unavailable",
			);
			expect(swapped).toBe(true);
			expect(await pathExists(finalSession)).toBe(false);
			// Native retirement can retain a private recovery copy. It must never
			// be published under an ID or remain in the attempt workspace.
			expect(await parent.getPath("0")).toBeNull();
			await expect(parent.readRange("0")).rejects.toThrow("artifact://0 not found");
			const recovery = path.join(artifactsDir, ".gjc-recovery");
			const retained = (await pathExists(recovery)) ? await countFilesContaining(recovery, marker) : 0;
			expect(await countFilesContaining(artifactsDir, marker)).toBe(retained);
		} finally {
			SessionManagerTestHooks.beforeRewriteFence = previousRewriteFence;
			if (child) await child.close().catch(() => undefined);
			store.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it("custody proof: rolls back a committed staged promotion when the parent store is replaced before final authority", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-custody-staged-after-commit-"));
		const artifactsDir = path.join(root, "artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifactsDir);
		const parent = new ArtifactManager(store);
		const finalSession = path.join(artifactsDir, "0-custody-child.jsonl");
		const marker = "custody-after-promotion-marker";
		let currentParent = parent;
		const replacementDir = path.join(root, "replacement-artifacts");
		await fs.mkdir(replacementDir, { recursive: true });
		const replacement = new ArtifactManager(replacementDir);
		let child: SessionManager | undefined;
		try {
			child = await SessionManager.stagedNestedManaged(
				finalSession,
				SessionManager.nestedManagedDestination(store, artifactsDir),
				store,
				undefined,
				"custody-after",
				undefined,
				root,
				parent,
				() => currentParent,
			);
			const id = await child.saveArtifact(marker, "tool");
			if (!id) throw new Error("Expected staged artifact");
			child.appendSessionInit({ systemPrompt: "custody", task: `artifact://${id}`, tools: [] });
			const committed = child;
			await committed.commitStaged({ deferArtifactFinalize: true });
			expect(await pathExists(finalSession)).toBe(true);
			expect(await parent.readRange("0")).toBe(marker);
			currentParent = replacement;
			expect(() => committed.assertStagedCommitAuthority()).toThrow(
				"managed_transcript_relocation_parent_authority_unavailable",
			);
			await committed.rollbackCommittedStaged();
			expect(await pathExists(finalSession)).toBe(false);
			// Native retirement can retain a private recovery copy. It must never
			// be published under an ID or remain in the attempt workspace.
			expect(await parent.getPath("0")).toBeNull();
			await expect(parent.readRange("0")).rejects.toThrow("artifact://0 not found");
			const recovery = path.join(artifactsDir, ".gjc-recovery");
			const retained = (await pathExists(recovery)) ? await countFilesContaining(recovery, marker) : 0;
			expect(await countFilesContaining(artifactsDir, marker)).toBe(retained);
		} finally {
			if (child) await child.close().catch(() => undefined);
			store.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it("custody proof: releases promoted staged children from the long-lived parent artifact owner registry", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-custody-staged-child-release-"));
		const artifactsDir = path.join(root, "artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifactsDir);
		const parent = new ArtifactManager(store);
		const refs: WeakRef<SessionManager>[] = [];
		const promoteAndClose = async (index: number): Promise<WeakRef<SessionManager>> => {
			let child: SessionManager | undefined = await SessionManager.stagedNestedManaged(
				path.join(artifactsDir, `0-custody-${index}.jsonl`),
				SessionManager.nestedManagedDestination(store, artifactsDir),
				store,
				undefined,
				`custody-${index}`,
				undefined,
				root,
				parent,
				() => parent,
			);
			const id = await child.saveArtifact(`custody child ${index}`, "tool");
			if (!id) throw new Error("Expected staged artifact");
			child.appendSessionInit({ systemPrompt: "custody", task: `artifact://${id}`, tools: [] });
			await child.commitStaged();
			const ref = new WeakRef(child);
			await child.close();
			child = undefined;
			return ref;
		};
		try {
			for (let index = 0; index < 4; index++) refs.push(await promoteAndClose(index));
			for (let attempt = 0; attempt < 30 && refs.some(ref => ref.deref() !== undefined); attempt++) {
				Bun.gc(true);
				await Bun.sleep(5);
			}
			expect(refs.every(ref => ref.deref() === undefined)).toBe(true);
		} finally {
			store.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it("custody proof: rechecks promoted parent authority before publishing child start and rolls back", async () => {
		const marker = "custody-executor-final-authority-marker";
		const harness = await createHarness(
			async context => {
				const latestUser = context.messages.toReversed().find(message => message.role === "user");
				const text = latestUser
					? typeof latestUser.content === "string"
						? latestUser.content
						: latestUser.content
								.filter(block => block.type === "text")
								.map(block => block.text)
								.join("\n")
					: "";
				if (!text.includes(marker)) return stopReply("Parent notification received.");
				return yieldCall("A-first");
			},
			"managed",
			undefined,
			{ autorouting: true },
		);
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const originalParentArtifacts = parent.getArtifactManager();
		if (!originalParentArtifacts) throw new Error("Expected the original parent artifact manager");
		const originalArtifactsDir = originalParentArtifacts.dir;
		const replacementDir = path.join(harness.root, "custody-replacement-artifacts");
		await fs.mkdir(replacementDir, { recursive: true });
		let replacement: ArtifactManager | undefined;
		let swapped = false;
		const realRefresh = SessionManager.prototype.refreshStagedCommitSnapshot;
		const refreshSpy = vi
			.spyOn(SessionManager.prototype, "refreshStagedCommitSnapshot")
			.mockImplementation(async function (this: SessionManager) {
				const result = await realRefresh.call(this);
				if (this !== parent && !swapped) {
					swapped = true;
					replacement = new ArtifactManager(
						new ManagedSessionDescendantStore(managedDirectoryRoot(harness.root), replacementDir),
					);
					parent.adoptArtifactManager(replacement);
				}
				return result;
			});
		const registerSpy = vi.spyOn(harness.manager, "registerLiveHandle");
		try {
			setAgentDir(harness.root);
			const jobId = await admit(harness, "custody-final-authority", [
				{
					id: "A-first",
					description: "custody final authority",
					assignment: `${marker}: complete the routed task.`,
					tier: "fast",
				},
			]);
			await harness.manager.getJob(jobId)?.promise;
			expect(swapped).toBe(true);
			expect(registerSpy).not.toHaveBeenCalled();
			expect(recordFor(harness.manager, "A-first")?.status).toBe("failed");
			expect(await countFilesContaining(originalArtifactsDir, marker)).toBe(0);
		} finally {
			refreshSpy.mockRestore();
			registerSpy.mockRestore();
			if (replacement) {
				parent.releaseArtifactManager(replacement);
				replacement.getManagedStore()?.close();
			}
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("phase proof: finalized staged publication refuses rollback and keeps transcript and artifact", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-phase-proof-finalize-"));
		const artifactsDir = path.join(root, "artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const store = new ManagedSessionDescendantStore(managedDirectoryRoot(root), artifactsDir);
		const parent = new ArtifactManager(store);
		const finalSession = path.join(artifactsDir, "0-phase-proof.jsonl");
		const marker = "phase-proof-frozen-marker";
		let child: SessionManager | undefined;
		try {
			child = await SessionManager.stagedNestedManaged(
				finalSession,
				SessionManager.nestedManagedDestination(store, artifactsDir),
				store,
				undefined,
				"phase-proof",
				undefined,
				root,
				parent,
				() => parent,
			);
			const id = await child.saveArtifact(marker, "tool");
			if (!id) throw new Error("Expected staged artifact");
			child.appendSessionInit({ systemPrompt: "phase proof", task: `artifact://${id}`, tools: [] });
			const committed = child;
			await committed.commitStaged({ deferArtifactFinalize: true });
			expect(await pathExists(finalSession)).toBe(true);
			committed.finalizeStagedCommit();
			await committed.rollbackCommittedStaged();
			expect(await pathExists(finalSession)).toBe(true);
			const publishedPath = await parent.getPath("0");
			expect(publishedPath).not.toBeNull();
			expect(await parent.readRange("0")).toBe(marker);
			const recovery = path.join(artifactsDir, ".gjc-recovery");
			const retained = (await pathExists(recovery)) ? await countFilesContaining(recovery, marker) : 0;
			expect(await countFilesContaining(artifactsDir, marker)).toBeGreaterThan(retained);
		} finally {
			if (child) await child.close().catch(() => undefined);
			store.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it("phase proof: finalizes staged start before a synchronous change-listener authority swap", async () => {
		const marker = "phase-proof-change-listener-marker";
		const artifactMarker = "phase-proof-change-artifact-marker";
		let publishedArtifactId: string | undefined;
		const harness = await createHarness(
			async context => {
				if (!contextContainsMarker(context, marker)) return stopReply("Parent notification received.");
				return yieldCall("A-first");
			},
			"managed",
			undefined,
			{ autorouting: true },
		);
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const originalParentArtifacts = parent.getArtifactManager();
		if (!originalParentArtifacts) throw new Error("Expected the original parent artifact manager");
		const originalArtifactsDir = originalParentArtifacts.dir;
		const replacementDir = path.join(harness.root, "phase-proof-change-replacement");
		await fs.mkdir(replacementDir, { recursive: true });
		let replacement: ArtifactManager | undefined;
		let swapped = false;
		let finalizedBeforeListener = false;
		let finalizeCalls = 0;
		const realFinalize = SessionManager.prototype.finalizeStagedCommit;
		const finalizeSpy = vi.spyOn(SessionManager.prototype, "finalizeStagedCommit").mockImplementation(function (
			this: SessionManager,
		) {
			finalizeCalls += 1;
			return realFinalize.call(this);
		});
		const restoreReplacement = (): void => {
			const adopted = replacement;
			if (!adopted) return;
			replacement = undefined;
			parent.releaseArtifactManager(adopted);
			adopted.getManagedStore()?.close();
		};
		const realCommit = SessionManager.prototype.commitStaged;
		const commitSpy = vi.spyOn(SessionManager.prototype, "commitStaged").mockImplementation(async function (
			this: SessionManager,
			options?: { deferArtifactFinalize?: boolean },
		) {
			const artifactId = await this.saveArtifact(artifactMarker, "tool");
			if (artifactId) publishedArtifactId = artifactId;
			return realCommit.call(this, options);
		});
		const unsubscribe = harness.manager.onChange(() => {
			if (swapped) return;
			const record = harness.manager.getSubagentRecords().find(entry => entry.subagentId.endsWith("A-first"));
			if (!record || !harness.manager.getLiveHandle(record.subagentId)) return;
			swapped = true;
			finalizedBeforeListener = finalizeCalls > 0;
			replacement = new ArtifactManager(
				new ManagedSessionDescendantStore(managedDirectoryRoot(harness.root), replacementDir),
			);
			parent.adoptArtifactManager(replacement);
			queueMicrotask(restoreReplacement);
		});
		try {
			setAgentDir(harness.root);
			const jobId = await admit(harness, "phase-proof-change", [
				{
					id: "A-first",
					description: "phase proof change listener",
					assignment: `${marker}: complete the routed task.`,
					tier: "fast",
				},
			]);
			await harness.manager.getJob(jobId)?.promise;
			expect(swapped).toBe(true);
			expect(finalizedBeforeListener).toBe(true);
			// Swapping artifact authority retires the running child, but only after its
			// staged publication was already finalized into the original store.
			expect(recordFor(harness.manager, "A-first")?.status).toBe("failed");
			expect(harness.manager.getJob(jobId)?.errorText).toContain("Tool session owner changed");
			expect(await fs.readFile(path.join(originalArtifactsDir, "0-A-first.jsonl"), "utf8")).toContain(marker);
			const recovery = path.join(originalArtifactsDir, ".gjc-recovery");
			const retained = (await pathExists(recovery)) ? await countFilesContaining(recovery, marker) : 0;
			expect(await countFilesContaining(originalArtifactsDir, marker)).toBeGreaterThan(retained);
			expect(publishedArtifactId).toBeDefined();
			const publishedPath = await originalParentArtifacts.getPath(publishedArtifactId!);
			expect(publishedPath).not.toBeNull();
			expect(publishedPath!).not.toContain(`${path.sep}.gjc-recovery${path.sep}`);
			expect(publishedPath!.endsWith(".jsonl")).toBe(false);
			expect(await originalParentArtifacts.readRange(publishedArtifactId!)).toBe(artifactMarker);
			expect(await countArtifactFilesContaining(originalArtifactsDir, artifactMarker)).toBeGreaterThan(0);
			expect(await countFilesContaining(replacementDir, artifactMarker)).toBe(0);
			expect(await countFilesContaining(replacementDir, marker)).toBe(0);
		} finally {
			unsubscribe();
			restoreReplacement();
			commitSpy.mockRestore();
			finalizeSpy.mockRestore();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("phase proof: finalizes staged start before a synchronous started-listener authority swap", async () => {
		const marker = "phase-proof-started-listener-marker";
		const artifactMarker = "phase-proof-started-artifact-marker";
		let publishedArtifactId: string | undefined;
		const harness = await createHarness(
			async context => {
				if (!contextContainsMarker(context, marker)) return stopReply("Parent notification received.");
				return yieldCall("A-first");
			},
			"managed",
			undefined,
			{ autorouting: true },
		);
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const originalParentArtifacts = parent.getArtifactManager();
		if (!originalParentArtifacts) throw new Error("Expected the original parent artifact manager");
		const originalArtifactsDir = originalParentArtifacts.dir;
		const replacementDir = path.join(harness.root, "phase-proof-started-replacement");
		await fs.mkdir(replacementDir, { recursive: true });
		let replacement: ArtifactManager | undefined;
		let swapped = false;
		let finalizedBeforeListener = false;
		let finalizeCalls = 0;
		const realFinalize = SessionManager.prototype.finalizeStagedCommit;
		const finalizeSpy = vi.spyOn(SessionManager.prototype, "finalizeStagedCommit").mockImplementation(function (
			this: SessionManager,
		) {
			finalizeCalls += 1;
			return realFinalize.call(this);
		});
		const restoreReplacement = (): void => {
			const adopted = replacement;
			if (!adopted) return;
			replacement = undefined;
			parent.releaseArtifactManager(adopted);
			adopted.getManagedStore()?.close();
		};
		const realCommit = SessionManager.prototype.commitStaged;
		const commitSpy = vi.spyOn(SessionManager.prototype, "commitStaged").mockImplementation(async function (
			this: SessionManager,
			options?: { deferArtifactFinalize?: boolean },
		) {
			const artifactId = await this.saveArtifact(artifactMarker, "tool");
			if (artifactId) publishedArtifactId = artifactId;
			return realCommit.call(this, options);
		});
		const unsubscribe = harness.eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
			const lifecycle = data as SubagentLifecyclePayload;
			if (swapped || lifecycle.status !== "started" || lifecycle.description !== "phase proof started listener")
				return;
			swapped = true;
			finalizedBeforeListener = finalizeCalls > 0;
			replacement = new ArtifactManager(
				new ManagedSessionDescendantStore(managedDirectoryRoot(harness.root), replacementDir),
			);
			parent.adoptArtifactManager(replacement);
			queueMicrotask(restoreReplacement);
		});
		try {
			setAgentDir(harness.root);
			const jobId = await admit(harness, "phase-proof-started", [
				{
					id: "A-first",
					description: "phase proof started listener",
					assignment: `${marker}: complete the routed task.`,
					tier: "fast",
				},
			]);
			await harness.manager.getJob(jobId)?.promise;
			expect(swapped).toBe(true);
			expect(finalizedBeforeListener).toBe(true);
			expect(recordFor(harness.manager, "A-first")?.status).toBe("failed");
			expect(harness.manager.getJob(jobId)?.errorText).toContain("Tool session owner changed");
			expect(await fs.readFile(path.join(originalArtifactsDir, "0-A-first.jsonl"), "utf8")).toContain(marker);
			const recovery = path.join(originalArtifactsDir, ".gjc-recovery");
			const retained = (await pathExists(recovery)) ? await countFilesContaining(recovery, marker) : 0;
			expect(await countFilesContaining(originalArtifactsDir, marker)).toBeGreaterThan(retained);
			expect(publishedArtifactId).toBeDefined();
			const publishedPath = await originalParentArtifacts.getPath(publishedArtifactId!);
			expect(publishedPath).not.toBeNull();
			expect(publishedPath!).not.toContain(`${path.sep}.gjc-recovery${path.sep}`);
			expect(publishedPath!.endsWith(".jsonl")).toBe(false);
			expect(await originalParentArtifacts.readRange(publishedArtifactId!)).toBe(artifactMarker);
			expect(await countArtifactFilesContaining(originalArtifactsDir, artifactMarker)).toBeGreaterThan(0);
			expect(await countFilesContaining(replacementDir, artifactMarker)).toBe(0);
			expect(await countFilesContaining(replacementDir, marker)).toBe(0);
		} finally {
			unsubscribe();
			restoreReplacement();
			commitSpy.mockRestore();
			finalizeSpy.mockRestore();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);

	it("phase proof: preserves finalized staged publication when live-handle registration fails", async () => {
		const marker = "phase-proof-registration-failure-marker";
		const harness = await createHarness(
			async context => {
				if (!contextContainsMarker(context, marker)) return stopReply("Parent notification received.");
				return yieldCall("A-first");
			},
			"managed",
			undefined,
			{ autorouting: true },
		);
		const previousDir = getAgentDir();
		const parent = harness.session.sessionManager;
		const originalParentArtifacts = parent.getArtifactManager();
		if (!originalParentArtifacts) throw new Error("Expected the original parent artifact manager");
		const originalArtifactsDir = originalParentArtifacts.dir;
		let finalized = false;
		const realFinalize = SessionManager.prototype.finalizeStagedCommit;
		const finalizeSpy = vi.spyOn(SessionManager.prototype, "finalizeStagedCommit").mockImplementation(function (
			this: SessionManager,
		) {
			finalized = true;
			return realFinalize.call(this);
		});
		const registerSpy = vi.spyOn(harness.manager, "registerLiveHandle").mockImplementation(() => {
			throw new Error("phase proof live handle registration failed");
		});
		const realRunSubprocess = executorModule.runSubprocess;
		let finalResult: SingleResult | undefined;
		const runSpy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const result = await realRunSubprocess(options);
			finalResult = result;
			return result;
		});
		try {
			setAgentDir(harness.root);
			const jobId = await admit(harness, "phase-proof-registration", [
				{
					id: "A-first",
					description: "phase proof registration failure",
					assignment: `${marker}: complete the routed task.`,
					tier: "fast",
				},
			]);
			await harness.manager.getJob(jobId)?.promise;
			expect(registerSpy).toHaveBeenCalled();
			expect(finalized).toBe(true);
			expect(recordFor(harness.manager, "A-first")?.status).toBe("failed");
			const failedJob = harness.manager.getJob(jobId);
			expect(failedJob?.errorText).toContain("Task failed; error recorded.");
			expect(failedJob?.setupFailureSummary).toBeUndefined();
			expect(finalResult?.preflightFenceCrossed).toBe(true);
			expect(finalResult?.preflightCommitFailure).toBe(true);
			expect(finalResult?.setupFailure).toBeUndefined();
			expect(finalResult?.preflightFailure).toBeUndefined();
			expect(await fs.readFile(path.join(originalArtifactsDir, "0-A-first.jsonl"), "utf8")).toContain(marker);
			const recovery = path.join(originalArtifactsDir, ".gjc-recovery");
			const retained = (await pathExists(recovery)) ? await countFilesContaining(recovery, marker) : 0;
			expect(await countFilesContaining(originalArtifactsDir, marker)).toBeGreaterThan(retained);
		} finally {
			registerSpy.mockRestore();
			runSpy.mockRestore();
			finalizeSpy.mockRestore();
			setAgentDir(previousDir);
			await harness.dispose();
		}
	}, 60_000);
});
