import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel, type Message } from "@gajae-code/ai";
import { getAgentDir, Snowflake, setAgentDir, withTimeout } from "@gajae-code/utils";
import { AsyncJobManager } from "../../src/async";
import { prepareAsyncDeliveryText } from "../../src/async/result-formatting";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import * as internalUrls from "../../src/internal-urls";
import type { CreateAgentSessionResult } from "../../src/sdk";
import * as sdkModule from "../../src/sdk";
import { CURRENT_SESSION_VERSION } from "../../src/sdk/session-readonly/format";
import { AgentSession, type AgentSessionEvent } from "../../src/session/agent-session";
import { ArtifactManager } from "../../src/session/artifacts";
import { AuthStorage } from "../../src/session/auth-storage";
import { createArtifactNamespace } from "../../src/session/internal/artifact-namespace";
import {
	ManagedSessionDescendantStore,
	managedDirectoryRoot,
} from "../../src/session/internal/managed-session-storage";
import { SessionManager, SessionManagerTestHooks } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { AgentOutputManager, TaskTool } from "../../src/task";
import * as discoveryModule from "../../src/task/discovery";
import type { AgentDefinition, SingleResult, TaskParams } from "../../src/task/types";
import type { ToolSession } from "../../src/tools";
import { EventBus } from "../../src/utils/event-bus";

const { InternalUrlRouter } = internalUrls;

const TEST_AGENT: AgentDefinition = {
	name: "executor",
	description: "Bounded implementation agent",
	systemPrompt: "You are an executor.",
	source: "bundled",
	tools: ["yield"],
};

function matchAgentOutputId(text: string, taskId: string): RegExpMatchArray | null {
	return text.match(new RegExp(`agent://((?:\\d+-[A-Za-z0-9][A-Za-z0-9_-]{0,47}\\.)*\\d+-${taskId})`));
}

function agentOutputIndex(id: string): number {
	return Number.parseInt(id.split(".").at(-1)!.split("-")[0]!, 10);
}

async function pathExists(target: string): Promise<boolean> {
	return fs.stat(target).then(
		() => true,
		() => false,
	);
}

async function waitForPathRemoval(target: string): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (!(await pathExists(target))) return;
		await Bun.sleep(5);
	}
}

function createAssistantMessage(text: string): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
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

function createYieldingSession(output: string, onPrompt?: () => void | Promise<void>): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const state = { messages: [] as Message[] };
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	const assistantMessage = createAssistantMessage(output);

	return {
		state,
		agent: { state: { systemPrompt: ["child-system"] } },
		model: undefined,
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["yield"],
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
			await onPrompt?.();
			state.messages.push(assistantMessage);
			emit({
				type: "tool_execution_end",
				toolCallId: "yield-call",
				toolName: "yield",
				result: {
					// Executor finalizes task output from yield details.data when present.
					content: [{ type: "text", text: output }],
					details: { status: "success", data: { result: output } },
				},
				isError: false,
			});
			emit({
				type: "agent_end",
				messages: [assistantMessage],
				stopReason: "completed",
			});
		},
		waitForIdle: async () => {},
		getLastAssistantMessage: () => state.messages.at(-1),
		abort: async () => {},
		dispose: async () => {},
	} as unknown as AgentSession;
}

type TestToolSession = ToolSession & { disposeSession: () => Promise<void> };

function createSession(sessionFile: string | null, sessionId = "test-in-memory-session"): TestToolSession {
	const cleanups = new Set<() => Promise<void> | void>();
	return {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => sessionFile,
		getSessionId: () => sessionId,
		getArtifactsDir: () => (sessionFile ? sessionFile.slice(0, -6) : null),
		getSessionSpawns: () => "*",
		registerSessionCleanup: (cleanup: () => Promise<void> | void) => {
			cleanups.add(cleanup);
			return () => cleanups.delete(cleanup);
		},
		disposeSession: async () => {
			const pending = Array.from(cleanups);
			cleanups.clear();
			await Promise.all(pending.map(async cleanup => await cleanup()));
		},
	} as unknown as TestToolSession;
}

function createSessionResult(session: AgentSession): CreateAgentSessionResult {
	return {
		session,
		extensionsResult: {} as CreateAgentSessionResult["extensionsResult"],
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	};
}

async function runDetachedTask(
	tool: TaskTool,
	task: { id: string; description: string; assignment: string } = {
		id: "NoSession",
		description: "produce output",
		assignment: "Return a result.",
	},
): Promise<string> {
	const manager = new AsyncJobManager({ onJobComplete: async () => {} });
	AsyncJobManager.setInstance(manager);
	const started = await tool.execute("tool-call", {
		agent: "executor",
		tasks: [task],
	} as TaskParams);
	const jobId = started.details?.async?.jobId;
	if (!jobId) throw new Error("Expected detached task job id");
	await manager.waitForAll();
	const resultText = manager.getJob(jobId)?.resultText;
	await manager.dispose({ timeoutMs: 100 });
	return resultText ?? "";
}

describe("task no-session output refs", () => {
	afterEach(() => {
		AsyncJobManager.resetForTests();
		InternalUrlRouter.resetForTests();
		vi.restoreAllMocks();
	});

	it("advertises durable agent:// output refs for in-memory parents and keeps them readable", async () => {
		const childOutput = "child full output that must remain readable after task return";
		const sessionId = `durable-read-${Snowflake.next()}`;
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession(childOutput)),
		);

		const session = createSession(null, sessionId);
		const tool = await TaskTool.create(session);
		const resultText = await runDetachedTask(tool);

		const uriMatch = matchAgentOutputId(resultText, "NoSession");
		expect(uriMatch).toBeTruthy();
		const outputId = uriMatch![1]!;
		const outputUri = `agent://${outputId}`;
		expect(resultText).toContain(`output stored in ${outputUri}`);
		expect(resultText).not.toContain("Task completed; output artifact unavailable.");

		const artifactsDir = session.getArtifactsDir?.();
		expect(artifactsDir).toBeTruthy();
		expect(path.dirname(artifactsDir!)).toBe(path.resolve(os.tmpdir()));
		expect(path.basename(artifactsDir!)).toStartWith("gjc-task-session-");
		expect(artifactsDir).not.toContain(sessionId);

		const outputPath = path.join(artifactsDir!, `${outputId}.md`);
		expect(await Bun.file(outputPath).exists()).toBe(true);
		const onDisk = await Bun.file(outputPath).text();
		// Yield finalization persists JSON-serialized yield data; the distinctive payload must survive.
		expect(onDisk).toContain(childOutput);

		const authorized = session.getAuthorizedArtifactsDirs?.() ?? [];
		expect(authorized.some(dir => path.resolve(dir) === path.resolve(artifactsDir!))).toBe(true);

		const resolved = await InternalUrlRouter.instance().resolve(outputUri, {
			cwd: session.cwd,
			getArtifactsDir: () => session.getArtifactsDir?.() ?? null,
			getAuthorizedArtifactsDirs: () => session.getAuthorizedArtifactsDirs?.() ?? [],
		});
		expect(resolved.content).toBe(onDisk);
		expect(resolved.content).toContain(childOutput);

		await session.disposeSession();
		expect(await pathExists(artifactsDir!)).toBe(false);
		expect(session.getArtifactsDir?.()).toBeNull();
	});

	it("keeps a nested subagent on the adopted parent artifact store", async () => {
		const grandchildOutput = "grandchild output that must land in the shared parent root";
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession(grandchildOutput)),
		);

		const parentRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-parent-root-"));
		const parentManager = new ArtifactManager(parentRoot);
		// A subagent session file lives inside the parent artifact root, and its
		// SessionManager adopts the parent manager instead of exposing its own dir.
		const session = createSession(path.join(parentRoot, "0-Child.jsonl"), `nested-${Snowflake.next()}`);
		session.getArtifactsDir = () => null;
		session.getArtifactManager = () => parentManager;
		session.isArtifactManagerAuthorized = manager => manager === parentManager;

		try {
			const resultText = await runDetachedTask(await TaskTool.create(session));
			const outputId = matchAgentOutputId(resultText, "NoSession")?.[1];
			expect(outputId).toBeTruthy();

			const sharedOutput = path.join(parentRoot, `${outputId}.md`);
			expect(await Bun.file(sharedOutput).text()).toContain(grandchildOutput);
			expect(await Bun.file(path.join(parentRoot, "0-Child", `${outputId}.md`)).exists()).toBe(false);

			const resolved = await InternalUrlRouter.instance().resolve(`agent://${outputId}`, {
				cwd: session.cwd,
				getArtifactsDir: () => parentRoot,
				getAuthorizedArtifactsDirs: () => [parentRoot],
			});
			expect(resolved.content).toContain(grandchildOutput);
		} finally {
			await session.disposeSession();
			await fs.rm(parentRoot, { recursive: true, force: true });
		}
	});

	it("shares one root and ID space with authorized descendants but denies foreign trees", async () => {
		const firstOutput = "architect findings for sibling review";
		const secondOutput = "architect second-pass output";
		const sessionId = `sibling-read-${Snowflake.next()}`;
		let call = 0;
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			call += 1;
			return createSessionResult(createYieldingSession(call === 1 ? firstOutput : secondOutput));
		});

		const session = createSession(null, sessionId);
		const priorAuthorizedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-prior-authorized-"));
		await Bun.write(path.join(priorAuthorizedRoot, "0-Historical.md"), "historical output");
		session.getAuthorizedArtifactsDirs = () => [priorAuthorizedRoot];
		const firstTool = await TaskTool.create(session);
		const secondTool = await TaskTool.create(session);
		const firstText = await runDetachedTask(firstTool, {
			id: "Architect",
			description: "review code",
			assignment: "Produce findings.",
		});
		const firstUriMatch = matchAgentOutputId(firstText, "Architect");
		expect(firstUriMatch).toBeTruthy();
		expect(agentOutputIndex(firstUriMatch![1]!)).toBe(0);
		const firstUri = `agent://${firstUriMatch![1]!}`;
		const firstArtifactsDir = session.getArtifactsDir?.();
		expect(firstArtifactsDir).toBeTruthy();

		const descendantRead = await InternalUrlRouter.instance().resolve(firstUri, {
			cwd: session.cwd,
			getArtifactsDir: () => null,
			getAuthorizedArtifactsDirs: () => session.getAuthorizedArtifactsDirs?.() ?? [],
		});
		expect(descendantRead.content).toContain(firstOutput);

		const secondText = await runDetachedTask(secondTool, {
			id: "Architect",
			description: "review prior findings",
			assignment: `Read ${firstUri} and critique.`,
		});
		const secondUriMatch = matchAgentOutputId(secondText, "Architect");
		expect(secondUriMatch).toBeTruthy();
		expect(secondUriMatch![1]).not.toBe(firstUriMatch![1]);
		expect(agentOutputIndex(secondUriMatch![1]!)).toBeGreaterThan(agentOutputIndex(firstUriMatch![1]!));

		const artifactsDir = session.getArtifactsDir?.();
		expect(artifactsDir).toBe(firstArtifactsDir);
		expect(await Bun.file(path.join(artifactsDir!, `${firstUriMatch![1]!}.md`)).text()).toContain(firstOutput);
		expect(await Bun.file(path.join(artifactsDir!, `${secondUriMatch![1]!}.md`)).text()).toContain(secondOutput);

		const foreignRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-foreign-"));
		try {
			await expect(
				InternalUrlRouter.instance().resolve(firstUri, {
					cwd: session.cwd,
					getArtifactsDir: () => foreignRoot,
					getAuthorizedArtifactsDirs: () => [],
				}),
			).rejects.toThrow(`agent://${firstUriMatch![1]!} not found`);
		} finally {
			await fs.rm(foreignRoot, { recursive: true, force: true });
			await session.disposeSession();
			await fs.rm(priorAuthorizedRoot, { recursive: true, force: true });
		}
		expect(await pathExists(artifactsDir!)).toBe(false);
	});

	it("adopts its owned manager instead of a foreign manager without a primary root", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("owned manager output")),
		);
		const foreignRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-foreign-manager-"));
		const foreignManager = new ArtifactManager(foreignRoot);
		const session = createSession(null, `foreign-manager-${Snowflake.next()}`);
		session.getArtifactManager = () => foreignManager;
		const tool = await TaskTool.create(session);
		const resultText = await runDetachedTask(tool);
		expect(matchAgentOutputId(resultText, "NoSession")).toBeTruthy();
		const artifactsDir = session.getArtifactsDir?.();
		expect(artifactsDir).toBeTruthy();
		expect(path.resolve(session.getArtifactManager?.()?.dir ?? "")).toBe(path.resolve(artifactsDir!));
		expect((await fs.readdir(foreignRoot)).filter(name => name.endsWith(".md"))).toHaveLength(0);
		await session.disposeSession();
		expect(session.getArtifactManager?.()).toBe(foreignManager);
		await fs.rm(foreignRoot, { recursive: true, force: true });
	});

	it("reuses an authorized ephemeral manager and preserves one numeric artifact ID space", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("shared ephemeral manager output")),
		);
		const owner = SessionManager.inMemory("/tmp");
		expect(await owner.saveArtifact("before task", "bash")).toBe("0");
		const manager = owner.getArtifactManager()!;
		const root = manager.dir;
		const session = createSession(null, `ephemeral-manager-${Snowflake.next()}`);
		session.getArtifactManager = () => owner.getArtifactManager();
		session.isArtifactManagerAuthorized = candidate => owner.isArtifactManagerAuthorized(candidate);

		const resultText = await runDetachedTask(await TaskTool.create(session));
		const outputId = matchAgentOutputId(resultText, "NoSession")?.[1];
		expect(outputId).toBeTruthy();
		expect(await Bun.file(path.join(root, `${outputId}.md`)).exists()).toBe(true);
		expect(session.getArtifactsDir?.()).toBeNull();
		expect(session.getArtifactManager?.()).toBe(manager);
		expect(await owner.saveArtifact("after task", "bash")).toBe("1");
		expect((await fs.readdir(root)).filter(name => /^\d+\..*\.log$/.test(name)).sort()).toEqual([
			"0.bash.log",
			"1.bash.log",
		]);

		await session.disposeSession();
		await owner.close();
		expect(
			await fs.stat(root).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	it("adopts a task-first fallback manager before later parent artifact saves", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("task-first child output")),
		);
		const owner = SessionManager.inMemory("/tmp");
		const session = createSession(null, `task-first-${Snowflake.next()}`);
		session.getArtifactManager = () => owner.getArtifactManager();
		session.isArtifactManagerAuthorized = candidate => owner.isArtifactManagerAuthorized(candidate);
		session.adoptArtifactManager = manager => owner.adoptArtifactManager(manager);
		session.releaseArtifactManager = manager => owner.releaseArtifactManager(manager);
		session.getAuthorizedArtifactsDirs = () => {
			const manager = owner.getArtifactManager();
			return manager ? [manager.dir] : [];
		};

		const resultText = await runDetachedTask(await TaskTool.create(session));
		const outputId = matchAgentOutputId(resultText, "NoSession")?.[1];
		expect(outputId).toBeTruthy();
		const adoptedManager = owner.getArtifactManager();
		expect(adoptedManager).toBeTruthy();
		expect(session.getArtifactManager?.()).toBe(adoptedManager);
		expect(owner.isArtifactManagerAuthorized(adoptedManager!)).toBe(true);

		const childArtifactId = await adoptedManager!.save("child task artifact", "task");
		const parentArtifactId = await owner.saveArtifact("later parent artifact", "bash");
		expect(childArtifactId).toBe("0");
		expect(parentArtifactId).toBe("1");
		expect(session.getAuthorizedArtifactsDirs?.().map(dir => path.resolve(dir))).toEqual([
			path.resolve(adoptedManager!.dir),
		]);

		const context = {
			cwd: session.cwd,
			getArtifactsDir: () => session.getArtifactsDir?.() ?? null,
			getAuthorizedArtifactsDirs: () => session.getAuthorizedArtifactsDirs?.() ?? [],
		};
		const childResolved = await InternalUrlRouter.instance().resolve(`artifact://${childArtifactId}`, context);
		const parentResolved = await InternalUrlRouter.instance().resolve(`artifact://${parentArtifactId}`, context);
		expect(childResolved.content).toBe("child task artifact");
		expect(parentResolved.content).toBe("later parent artifact");
		expect(await Bun.file(path.join(adoptedManager!.dir, `${outputId}.md`)).exists()).toBe(true);

		const root = adoptedManager!.dir;
		await session.disposeSession();
		await owner.close();
		expect(await pathExists(root)).toBe(false);
	});

	it("rejects a delayed task before adopting a successor session's store", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		const successorRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-owner-change-store-"));
		const successorManager = new ArtifactManager(successorRoot);
		let ownerToken = Symbol("predecessor-owner");
		const session = createSession(null, `owner-change-store-${Snowflake.next()}`);
		session.getArtifactOwnerToken = () => ownerToken;
		session.getSessionIdentityGeneration = () => 1;
		session.ensureArtifactManager = async () => {
			await Promise.resolve();
			ownerToken = Symbol("successor-owner");
			return successorManager;
		};
		session.isArtifactManagerAuthorized = candidate => candidate === successorManager;

		const asyncManager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(asyncManager);
		const register = vi.spyOn(asyncManager, "register");
		try {
			const tool = await TaskTool.create(session);
			const pending = tool.execute("tool-call", {
				agent: "executor",
				tasks: [{ id: "NoSession", description: "produce output", assignment: "Return a result." }],
			} as TaskParams);

			await expect(pending).rejects.toThrow("Tool session owner changed");
			expect(register).not.toHaveBeenCalled();
			expect(session.getArtifactsDir?.()).toBeNull();
			expect(await fs.readdir(successorRoot)).toEqual([]);
		} finally {
			await asyncManager.dispose({ timeoutMs: 100 });
			await session.disposeSession();
			await fs.rm(successorRoot, { recursive: true, force: true });
		}
	});

	it("rejects a task after an owner change while output IDs are being allocated", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		let ownerToken = Symbol("predecessor-owner");
		const session = createSession(null, `owner-change-ids-${Snowflake.next()}`);
		session.getArtifactOwnerToken = () => ownerToken;
		session.getSessionIdentityGeneration = () => 1;
		// Session-lifetime storage installs its own output manager during admission.
		const allocateBatch = vi
			.spyOn(AgentOutputManager.prototype, "allocateBatch")
			.mockImplementationOnce(async ids => {
				await Promise.resolve();
				ownerToken = Symbol("successor-owner");
				return ids.map(id => `0-${id}`);
			});

		const asyncManager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(asyncManager);
		const register = vi.spyOn(asyncManager, "register");
		try {
			const tool = await TaskTool.create(session);
			const pending = tool.execute("tool-call", {
				agent: "executor",
				tasks: [{ id: "NoSession", description: "produce output", assignment: "Return a result." }],
			} as TaskParams);

			await expect(pending).rejects.toThrow("Tool session owner changed");
			expect(allocateBatch).toHaveBeenCalledTimes(1);
			expect(register).not.toHaveBeenCalled();
		} finally {
			await asyncManager.dispose({ timeoutMs: 100 });
			await session.disposeSession();
		}
	});

	it.each([
		"release-a",
		"replace-b",
	] as const)("does not write output body or metadata into an explicit path retired during child execution (%s)", async mode => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-explicit-retired-"));
		const sessionAFile = path.join(root, "session-a.jsonl");
		const sessionBFile = path.join(root, "session-b.jsonl");
		const sessionADir = sessionAFile.slice(0, -6);
		const sessionBDir = sessionBFile.slice(0, -6);
		await fs.mkdir(sessionADir, { recursive: true });
		await fs.mkdir(sessionBDir, { recursive: true });
		let currentFile = sessionAFile;
		let ownerToken = Symbol("explicit-store-A");
		const session = createSession(sessionAFile, `explicit-retired-${mode}-${Snowflake.next()}`);
		session.getSessionFile = () => currentFile;
		session.getArtifactsDir = () => currentFile.slice(0, -6);
		session.getArtifactOwnerToken = () => ownerToken;
		session.getSessionIdentityGeneration = () => 1;
		session.captureTaskArtifactOwner = () => {
			const capturedFile = currentFile;
			const capturedToken = ownerToken;
			return () => currentFile === capturedFile && ownerToken === capturedToken;
		};
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(
				createYieldingSession("retired explicit path output", () => {
					if (mode === "release-a") {
						ownerToken = Symbol("explicit-store-released");
					} else {
						currentFile = sessionBFile;
						ownerToken = Symbol("explicit-store-B");
					}
				}),
			),
		);
		try {
			const resultText = await runDetachedTask(await TaskTool.create(session));
			expect(resultText).not.toContain("agent://0-NoSession");
			expect(await pathExists(path.join(sessionADir, "0-NoSession.md"))).toBe(false);
			expect(await pathExists(path.join(sessionADir, "0-NoSession.md.meta.json"))).toBe(false);
			expect(await pathExists(path.join(sessionBDir, "0-NoSession.md"))).toBe(false);
			expect(await pathExists(path.join(sessionBDir, "0-NoSession.md.meta.json"))).toBe(false);
		} finally {
			await session.disposeSession();
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("stays unavailable without adopting a temporary root when SDK ensureArtifactManager initially returns null", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("must remain unavailable")),
		);
		const session = createSession(null, `sdk-null-manager-${Snowflake.next()}`);
		const ensureArtifactManager = vi.fn(async () => null);
		session.ensureArtifactManager = ensureArtifactManager;
		session.getArtifactManager = () => null;
		session.isArtifactManagerAuthorized = () => false;
		const mkdtemp = vi.spyOn(fs, "mkdtemp");
		try {
			const resultText = await runDetachedTask(await TaskTool.create(session));
			expect(ensureArtifactManager).toHaveBeenCalledTimes(1);
			expect(resultText).toContain("Task completed; output artifact unavailable.");
			expect(matchAgentOutputId(resultText, "NoSession")).toBeNull();
			expect(session.getArtifactsDir?.()).toBeNull();
			expect(session.getAuthorizedArtifactsDirs?.() ?? []).toEqual([]);
			expect(mkdtemp).not.toHaveBeenCalled();
		} finally {
			await session.disposeSession();
		}
	});

	it("rejects result delivery when the task session owner changes during execution", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		let ownerToken = Symbol("predecessor-owner");
		const session = createSession(null, `owner-change-result-${Snowflake.next()}`);
		session.getArtifactOwnerToken = () => ownerToken;
		session.getSessionIdentityGeneration = () => 1;
		const runSubprocess = async (): Promise<SingleResult> => {
			await Promise.resolve();
			ownerToken = Symbol("successor-owner");
			return {
				index: 0,
				id: "0-NoSession",
				agent: "executor",
				agentSource: "bundled",
				task: "Return a result.",
				assignment: "Return a result.",
				exitCode: 0,
				output: "sensitive output that must not be delivered",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
			};
		};

		const asyncManager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(asyncManager);
		try {
			const tool = await TaskTool.create(session, { runSubprocess });
			const started = await tool.execute("tool-call", {
				agent: "executor",
				tasks: [{ id: "NoSession", description: "produce output", assignment: "Return a result." }],
			} as TaskParams);
			const jobId = started.details?.async?.jobId;
			if (!jobId) throw new Error("Expected detached task job id");
			await asyncManager.waitForAll();
			const job = asyncManager.getJob(jobId);
			expect(job?.status).toBe("failed");
			expect(job?.resultText ?? "").not.toContain("sensitive output");
		} finally {
			await asyncManager.dispose({ timeoutMs: 100 });
			await session.disposeSession();
		}
	});

	it("linearizes parent first-save with first task artifact initialization", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("concurrent task output")),
		);
		const owner = SessionManager.inMemory("/tmp");
		const session = createSession(null, `concurrent-artifacts-${Snowflake.next()}`);
		session.getArtifactManager = () => owner.getArtifactManager();
		session.isArtifactManagerAuthorized = candidate => owner.isArtifactManagerAuthorized(candidate);
		session.adoptArtifactManager = manager => owner.adoptArtifactManager(manager);
		session.releaseArtifactManager = manager => owner.releaseArtifactManager(manager);
		session.getAuthorizedArtifactsDirs = () => {
			const manager = owner.getArtifactManager();
			return manager ? [manager.dir] : [];
		};
		const initializationEntered = Promise.withResolvers<void>();
		const releaseInitialization = Promise.withResolvers<void>();
		const taskEnsureEntered = Promise.withResolvers<void>();
		SessionManagerTestHooks.beforeEphemeralArtifactManagerInstall = async () => {
			initializationEntered.resolve();
			await releaseInitialization.promise;
		};
		session.ensureArtifactManager = async () => {
			taskEnsureEntered.resolve();
			return owner.ensureArtifactManager();
		};

		let root: string | undefined;
		try {
			const tool = await TaskTool.create(session);
			const parentSave = owner.saveArtifact("concurrent parent artifact", "bash");
			await initializationEntered.promise;
			const taskRun = runDetachedTask(tool);
			await taskEnsureEntered.promise;
			expect(owner.getArtifactManager()).toBeNull();
			releaseInitialization.resolve();

			const [parentArtifactId, resultText] = await Promise.all([parentSave, taskRun]);
			expect(parentArtifactId).toBe("0");
			expect(matchAgentOutputId(resultText, "NoSession")).toBeTruthy();
			const canonicalManager = owner.getArtifactManager();
			expect(canonicalManager).toBeTruthy();
			expect(session.getArtifactManager?.()).toBe(canonicalManager);
			expect(owner.isArtifactManagerAuthorized(canonicalManager!)).toBe(true);
			root = canonicalManager!.dir;

			const childArtifactId = await canonicalManager!.save("concurrent child artifact", "task");
			expect(childArtifactId).toBe("1");
			expect(session.getAuthorizedArtifactsDirs?.().map(dir => path.resolve(dir))).toEqual([path.resolve(root)]);
			const context = {
				cwd: session.cwd,
				getArtifactsDir: () => session.getArtifactsDir?.() ?? null,
				getAuthorizedArtifactsDirs: () => session.getAuthorizedArtifactsDirs?.() ?? [],
			};
			expect((await InternalUrlRouter.instance().resolve("artifact://0", context)).content).toBe(
				"concurrent parent artifact",
			);
			expect((await InternalUrlRouter.instance().resolve("artifact://1", context)).content).toBe(
				"concurrent child artifact",
			);
			expect((await fs.readdir(root)).filter(name => /^\.artifact-id-|^\d+\..*\.log$/.test(name)).sort()).toEqual([
				".artifact-id-0",
				".artifact-id-1",
				"0.bash.log",
				"1.task.log",
			]);
		} finally {
			SessionManagerTestHooks.beforeEphemeralArtifactManagerInstall = undefined;
			releaseInitialization.resolve();
			await session.disposeSession();
			await owner.close();
		}
		if (!root) throw new Error("Expected canonical artifact root");
		expect(await pathExists(root)).toBe(false);
		expect(owner.getArtifactManager()).toBeNull();
	});

	it("keeps the canonical manager owned when task authorization registration fails", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("canonical rollback output")),
		);
		const owner = SessionManager.inMemory("/tmp");
		const session = createSession(null, `canonical-rollback-${Snowflake.next()}`);
		session.getArtifactManager = () => owner.getArtifactManager();
		session.isArtifactManagerAuthorized = candidate => owner.isArtifactManagerAuthorized(candidate);
		session.ensureArtifactManager = () => owner.ensureArtifactManager();
		session.getAuthorizedArtifactsDirs = () => {
			const manager = owner.getArtifactManager();
			return manager ? [manager.dir] : [];
		};
		session.registerSessionCleanup = () => {
			throw new Error("cleanup registry unavailable");
		};

		const resultText = await runDetachedTask(await TaskTool.create(session));
		expect(resultText).toContain("Task completed; output artifact unavailable.");
		expect(matchAgentOutputId(resultText, "NoSession")).toBeNull();
		const manager = owner.getArtifactManager();
		expect(manager).toBeTruthy();
		expect(owner.isArtifactManagerAuthorized(manager!)).toBe(true);
		expect(session.getArtifactsDir?.()).toBeNull();
		expect(await owner.saveArtifact("parent survives task rollback", "bash")).toBe("0");
		const resolved = await InternalUrlRouter.instance().resolve("artifact://0", {
			cwd: session.cwd,
			getArtifactsDir: () => null,
			getAuthorizedArtifactsDirs: () => session.getAuthorizedArtifactsDirs?.() ?? [],
		});
		expect(resolved.content).toBe("parent survives task rollback");

		const root = manager!.dir;
		await owner.close();
		expect(await pathExists(root)).toBe(false);
		expect(owner.isArtifactManagerAuthorized(manager!)).toBe(false);
	});

	it("delegates dynamic session artifact getters from first-task store A to adopted store B and back on release", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		let createdSessions = 0;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () =>
			createSessionResult(createYieldingSession(`dynamic artifact output ${++createdSessions}`)),
		);
		const owner = SessionManager.inMemory("/tmp");
		const session = createSession(null, `dynamic-artifacts-${Snowflake.next()}`);
		const sessionGetArtifactsDir = () => owner.getArtifactsDir();
		const sessionGetAuthorizedArtifactsDirs = () => {
			const manager = owner.getArtifactManager();
			return manager ? [manager.dir] : [];
		};
		const sessionGetArtifactManager = () => owner.getArtifactManager();
		const sessionIsArtifactManagerAuthorized = (candidate: ArtifactManager) =>
			owner.isArtifactManagerAuthorized(candidate);
		const sessionEnsureArtifactManager = () => owner.ensureArtifactManager();
		const sessionAdoptArtifactManager = (manager: ArtifactManager) => owner.adoptArtifactManager(manager);
		const sessionReleaseArtifactManager = (manager: ArtifactManager) => owner.releaseArtifactManager(manager);
		session.getArtifactsDir = sessionGetArtifactsDir;
		session.getAuthorizedArtifactsDirs = sessionGetAuthorizedArtifactsDirs;
		session.getArtifactManager = sessionGetArtifactManager;
		session.isArtifactManagerAuthorized = sessionIsArtifactManagerAuthorized;
		session.ensureArtifactManager = sessionEnsureArtifactManager;
		session.adoptArtifactManager = sessionAdoptArtifactManager;
		session.releaseArtifactManager = sessionReleaseArtifactManager;

		const adoptedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-adopted-store-b-"));
		const adoptedManager = new ArtifactManager(adoptedRoot);
		let firstRoot: string | undefined;
		try {
			const tool = await TaskTool.create(session);
			const firstText = await runDetachedTask(tool);
			const firstId = matchAgentOutputId(firstText, "NoSession")?.[1];
			expect(firstId).toBeTruthy();
			const initialManager = owner.getArtifactManager();
			expect(initialManager).toBeTruthy();
			const rootA = initialManager!.dir;
			firstRoot = rootA;
			expect(session.getArtifactManager).toBe(sessionGetArtifactManager);
			expect(session.isArtifactManagerAuthorized).toBe(sessionIsArtifactManagerAuthorized);
			expect(session.getArtifactsDir).toBe(sessionGetArtifactsDir);
			expect(session.getAuthorizedArtifactsDirs).toBe(sessionGetAuthorizedArtifactsDirs);
			expect(session.getArtifactManager?.()).toBe(initialManager);
			expect(session.isArtifactManagerAuthorized?.(initialManager!)).toBe(true);
			expect(session.getArtifactsDir?.()).toBeNull();
			expect((session.getAuthorizedArtifactsDirs?.() ?? []).map(dir => path.resolve(dir))).toEqual([
				path.resolve(rootA),
			]);
			expect(await Bun.file(path.join(rootA, `${firstId}.md`)).exists()).toBe(true);

			session.adoptArtifactManager?.(adoptedManager);
			expect(owner.getArtifactManager()).toBe(adoptedManager);
			expect(owner.isArtifactManagerAuthorized(initialManager!)).toBe(false);
			expect(session.getArtifactManager?.()).toBe(adoptedManager);
			expect(session.isArtifactManagerAuthorized?.(initialManager!)).toBe(false);
			expect(session.isArtifactManagerAuthorized?.(adoptedManager)).toBe(true);
			expect(session.getArtifactsDir?.()).toBeNull();
			expect((session.getAuthorizedArtifactsDirs?.() ?? []).map(dir => path.resolve(dir))).toEqual([
				path.resolve(adoptedRoot),
			]);

			const adoptedText = await runDetachedTask(tool);
			const adoptedId = matchAgentOutputId(adoptedText, "NoSession")?.[1];
			expect(adoptedId).toBeTruthy();
			expect(adoptedId).not.toBe(firstId);
			expect(await Bun.file(path.join(adoptedRoot, `${adoptedId}.md`)).exists()).toBe(true);
			expect(await Bun.file(path.join(rootA, `${adoptedId}.md`)).exists()).toBe(false);

			session.releaseArtifactManager?.(adoptedManager);
			expect(owner.getArtifactManager()).toBe(initialManager);
			expect(session.getArtifactManager?.()).toBe(initialManager);
			expect(session.isArtifactManagerAuthorized?.(adoptedManager)).toBe(false);
			expect(session.isArtifactManagerAuthorized?.(initialManager!)).toBe(true);
			expect(session.getArtifactsDir?.()).toBeNull();
			expect((session.getAuthorizedArtifactsDirs?.() ?? []).map(dir => path.resolve(dir))).toEqual([
				path.resolve(rootA),
			]);
			expect(await Bun.file(path.join(rootA, `${firstId}.md`)).exists()).toBe(true);
			expect(await Bun.file(path.join(rootA, `${adoptedId}.md`)).exists()).toBe(false);
		} finally {
			if (owner.getArtifactManager() === adoptedManager) owner.releaseArtifactManager(adoptedManager);
			await session.disposeSession();
			await owner.close();
			await fs.rm(adoptedRoot, { recursive: true, force: true });
		}
		expect(firstRoot).toBeTruthy();
		if (firstRoot) expect(await pathExists(firstRoot)).toBe(false);
	});

	it("keeps SessionManager ephemeral artifacts readable when resume rolls back after adoption", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-ephemeral-resume-rollback-"));
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		let runtime: AgentSession | undefined;
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled test model");
			authStorage.setRuntimeApiKey("anthropic", "test-key");
			const owner = SessionManager.inMemory(cwd, new FileSessionStorage());
			runtime = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model, systemPrompt: ["Test"], tools: [] },
				}),
				sessionManager: owner,
				settings: Settings.isolated(),
				modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
			});

			expect(await owner.saveArtifact("ephemeral predecessor", "bash")).toBe("0");
			const predecessorManager = owner.getArtifactManager()!;
			const predecessorRoot = predecessorManager.dir;
			const targetFile = path.join(cwd, "existing-populated.jsonl");
			await Bun.write(
				targetFile,
				`${JSON.stringify({
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: "ephemeral-rollback-target",
					timestamp: "2026-08-04T00:00:00.000Z",
					cwd,
				})}\n${JSON.stringify({
					type: "message",
					id: "target-message",
					parentId: null,
					timestamp: "2026-08-04T00:00:01.000Z",
					message: { role: "user", content: "target", timestamp: 1 },
				})}\n`,
			);
			const context = {
				cwd,
				getArtifactsDir: () => owner.getArtifactManager()?.dir ?? null,
				getAuthorizedArtifactsDirs: () => {
					const manager = owner.getArtifactManager();
					return manager ? [manager.dir] : [];
				},
			};

			const ensureOnDisk = vi
				.spyOn(owner, "ensureOnDisk")
				.mockRejectedValueOnce(new Error("injected post-adoption resume failure"));
			await expect(runtime.switchSession(targetFile)).rejects.toThrow("injected post-adoption resume failure");
			ensureOnDisk.mockRestore();
			expect(owner.getArtifactManager()).toBe(predecessorManager);
			expect(owner.isArtifactManagerAuthorized(predecessorManager)).toBe(true);
			expect(await pathExists(predecessorRoot)).toBe(true);
			expect((await InternalUrlRouter.instance().resolve("artifact://0", context)).content).toBe(
				"ephemeral predecessor",
			);

			expect(await runtime.switchSession(targetFile)).toBe(true);
			await waitForPathRemoval(predecessorRoot);
			expect(await pathExists(predecessorRoot)).toBe(false);
			expect(owner.isArtifactManagerAuthorized(predecessorManager)).toBe(false);
			expect(owner.getArtifactManager()?.dir).toBe(targetFile.slice(0, -6));
		} finally {
			if (runtime) await runtime.dispose();
			authStorage.close();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("stages task fallback authority for managed legacy-local resume and restores it on rollback", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-managed-task-first-resume-"));
		const agentDir = path.join(cwd, "agent");
		const originalAgentDir = getAgentDir();
		setAgentDir(agentDir);
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		let runtime: AgentSession | undefined;
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled test model");
			authStorage.setRuntimeApiKey("anthropic", "test-key");
			const destination = SessionManager.managedDestination(cwd, agentDir);
			const target = SessionManager.create(cwd, destination);
			target.appendMessage({ role: "user", content: "managed target", timestamp: 1 });
			await target.ensureOnDisk();
			const targetFile = target.getSessionFile();
			if (!targetFile) throw new Error("Expected managed target session file");
			const targetSessionId = target.getSessionId();
			const targetLocalRoot = internalUrls.resolveLocalRoot({
				getAgentDir: () => agentDir,
				isManagedDestination: () => true,
				getSessionId: () => targetSessionId,
			});
			await target.close();
			// Plant a managed legacy-local tree with *non*-owner-only modes (default
			// umask). Production must resecure mode drift once during captureTree
			// rather than aborting switchSession with bare mode_mismatch.
			const legacyLocalDir = path.join(targetFile.slice(0, -6), "local");
			await fs.mkdir(legacyLocalDir, { recursive: true, mode: 0o755 });
			await fs.writeFile(path.join(legacyLocalDir, "legacy.txt"), "managed legacy payload", {
				mode: 0o644,
			});

			const owner = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
			const currentFile = owner.getSessionFile();
			expect(currentFile).toBeTruthy();
			expect(currentFile).not.toBe(targetFile);
			runtime = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model, systemPrompt: ["Test"], tools: [] },
				}),
				sessionManager: owner,
				settings: Settings.isolated(),
				modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
			});
			const fallbackRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-managed-task-fallback-"));
			const fallbackManager = new ArtifactManager(fallbackRoot);
			expect(await fallbackManager.save("fallback predecessor", "task")).toBe("0");
			owner.adoptArtifactManager(fallbackManager);
			runtime.registerToolSessionTransitionCleanup(async () => {
				owner.releaseArtifactManager(fallbackManager);
				await fs.rm(fallbackRoot, { recursive: true, force: true });
			});

			const readiness = vi
				.spyOn(internalUrls, "initializeLocalRoot")
				.mockRejectedValueOnce(new Error("injected managed local-root failure"));
			await expect(runtime.switchSession(targetFile)).rejects.toThrow("injected managed local-root failure");
			readiness.mockRestore();
			expect(owner.getSessionFile()).toBe(currentFile);
			expect(owner.getArtifactManager()).toBe(fallbackManager);
			expect(owner.isArtifactManagerAuthorized(fallbackManager)).toBe(true);
			expect(await fallbackManager.getPath("0")).toBe(path.join(fallbackRoot, "0.task.log"));
			expect(await Bun.file((await fallbackManager.getPath("0"))!).text()).toBe("fallback predecessor");
			expect(await pathExists(path.join(targetLocalRoot, ".gjc-local-legacy-migrated-v1"))).toBe(false);

			expect(await runtime.switchSession(targetFile)).toBe(true);
			expect(await pathExists(fallbackRoot)).toBe(false);
			expect(owner.isArtifactManagerAuthorized(fallbackManager)).toBe(false);
			const localPath = internalUrls.resolveLocalUrlToPath("local://legacy.txt", {
				getAgentDir: () => agentDir,
				getArtifactsDir: () => owner.getArtifactsDir(),
				isManagedDestination: () => owner.isManagedDestination(),
				getManagedLegacyLocalMigrationSource: () => owner.getManagedLegacyLocalMigrationSource(),
				getSessionId: () => owner.getSessionId(),
			});
			expect(await Bun.file(localPath).text()).toBe("managed legacy payload");
			expect(path.dirname(localPath)).toBe(targetLocalRoot);
			const migrationMarker = await Bun.file(
				path.join(path.dirname(localPath), ".gjc-local-legacy-migrated-v1"),
			).text();
			expect(["verified\n", "cleanup_pending\n"]).toContain(migrationMarker);
			expect(migrationMarker).not.toBe("absent\n");
			expect(path.resolve(localPath)).not.toStartWith(path.resolve(legacyLocalDir));
		} finally {
			if (runtime) await runtime.dispose();
			authStorage.close();
			setAgentDir(originalAgentDir);
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("settles a live detached task before resume retires its captured artifact root", async () => {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-detached-task-resume-"));
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		const asyncManager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(asyncManager);
		let runtime: AgentSession | undefined;
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-20250514");
			if (!model) throw new Error("Expected bundled test model");
			authStorage.setRuntimeApiKey("anthropic", "test-key");
			const owner = SessionManager.inMemory(cwd, new FileSessionStorage());
			runtime = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model, systemPrompt: ["Test"], tools: [] },
				}),
				sessionManager: owner,
				settings: Settings.isolated(),
				modelRegistry: new ModelRegistry(authStorage, path.join(cwd, "models.yml")),
				agentId: "owner",
			});
			expect(await owner.saveArtifact("predecessor artifact", "bash")).toBe("0");
			const predecessorManager = owner.getArtifactManager()!;
			const predecessorRoot = predecessorManager.dir;
			const lateWriteFinished = Promise.withResolvers<void>();
			const lateWriteObservedRoot = Promise.withResolvers<boolean>();
			const jobId = asyncManager.register(
				"task",
				"detached predecessor task",
				async ({ signal }) => {
					if (!signal.aborted)
						await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
					lateWriteObservedRoot.resolve(await pathExists(predecessorRoot));
					await Bun.write(path.join(predecessorRoot, "late-task.md"), "settled before retirement");
					lateWriteFinished.resolve();
					return "cancelled";
				},
				{
					id: "detached-predecessor-job",
					ownerId: "owner",
					metadata: { subagent: { id: "detached-child", agent: "executor", agentSource: "bundled" } },
				},
			);
			asyncManager.registerSubagentRecord({
				subagentId: "detached-child",
				ownerId: "owner",
				currentJobId: jobId,
				historicalJobIds: [],
				status: "running",
				sessionFile: null,
				resumable: true,
			});

			const targetFile = path.join(cwd, "detached-target.jsonl");
			await Bun.write(
				targetFile,
				`${JSON.stringify({
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: "detached-target",
					timestamp: "2026-08-04T00:00:00.000Z",
					cwd,
				})}\n${JSON.stringify({
					type: "message",
					id: "detached-target-message",
					parentId: null,
					timestamp: "2026-08-04T00:00:01.000Z",
					message: { role: "user", content: "successor", timestamp: 1 },
				})}\n`,
			);

			expect(await runtime.switchSession(targetFile)).toBe(true);
			await lateWriteFinished.promise;
			expect(await lateWriteObservedRoot.promise).toBe(true);
			await waitForPathRemoval(predecessorRoot);
			expect(await pathExists(predecessorRoot)).toBe(false);
			await Bun.sleep(25);
			expect(await pathExists(predecessorRoot)).toBe(false);
			expect(asyncManager.getSubagentRecord("detached-child")).toBeUndefined();
			expect(asyncManager.getJob(jobId)?.status).not.toBe("running");
			expect(owner.isArtifactManagerAuthorized(predecessorManager)).toBe(false);
			const successorManager = owner.getArtifactManager();
			expect(successorManager).toBeTruthy();
			expect(successorManager!.dir).toBe(targetFile.slice(0, -6));
			expect(await Bun.file(path.join(successorManager!.dir, "late-task.md")).exists()).toBe(false);
			expect(await owner.saveArtifact("successor artifact", "bash")).toBe("0");
		} finally {
			if (runtime) await runtime.dispose();
			await asyncManager.dispose({ timeoutMs: 100 });
			AsyncJobManager.setInstance(undefined);
			authStorage.close();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});
	it("retires a task-first fallback on resume and restores the persisted artifact root", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("task-first resume output")),
		);
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-first-resume-"));
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		let runtime: AgentSession | undefined;
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled test model");
			authStorage.setRuntimeApiKey("anthropic", "test-key");
			const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
			const owner = SessionManager.inMemory(cwd, new FileSessionStorage());
			let hookSession: TestToolSession | undefined;
			let hookFallbackManager: ArtifactManager | undefined;
			let hookFallbackRoot: string | undefined;
			let hookObservation:
				| { rootExists: boolean; fallbackAuthorized: boolean; currentManager: ArtifactManager | null }
				| undefined;
			const extensionRunner = {
				hasHandlers: vi.fn(() => false),
				emit: vi.fn(async (event: { type: string }) => {
					if (event.type !== "session_switch" || !hookSession || !hookFallbackManager || !hookFallbackRoot) return;
					hookObservation = {
						rootExists: await pathExists(hookFallbackRoot),
						fallbackAuthorized: owner.isArtifactManagerAuthorized(hookFallbackManager),
						currentManager: hookSession.getArtifactManager?.() ?? null,
					};
				}),
			} as unknown as ExtensionRunner;
			runtime = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: { model, systemPrompt: ["Test"], tools: [] },
				}),
				sessionManager: owner,
				settings: Settings.isolated(),
				modelRegistry,
				extensionRunner,
			});

			let transitionCleanupCount = 0;
			const session = createSession(null, `task-first-resume-${Snowflake.next()}`);
			hookSession = session;
			session.getArtifactManager = () => owner.getArtifactManager();
			session.isArtifactManagerAuthorized = candidate => owner.isArtifactManagerAuthorized(candidate);
			session.adoptArtifactManager = manager => owner.adoptArtifactManager(manager);
			session.releaseArtifactManager = manager => owner.releaseArtifactManager(manager);
			session.getAuthorizedArtifactsDirs = () => {
				const manager = owner.getArtifactManager();
				return manager ? [manager.dir] : [];
			};
			let disposalCleanupCount = 0;
			runtime.registerToolSessionCleanup(() => {
				disposalCleanupCount++;
			});
			session.registerSessionCleanup = cleanup =>
				runtime!.registerToolSessionTransitionCleanup(async () => {
					transitionCleanupCount++;
					await cleanup();
				});

			const targetFile = path.join(cwd, "existing-populated.jsonl");
			await Bun.write(
				targetFile,
				`${JSON.stringify({
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: "persisted-target",
					timestamp: "2026-08-04T00:00:00.000Z",
					cwd,
				})}\n${JSON.stringify({
					type: "message",
					id: "persisted-message",
					parentId: null,
					timestamp: "2026-08-04T00:00:01.000Z",
					message: { role: "user", content: "persisted target", timestamp: 1 },
				})}\n`,
			);
			const persistedManager = new ArtifactManager(targetFile.slice(0, -6));
			expect(await persistedManager.save("persisted before restart", "read")).toBe("0");

			await runDetachedTask(await TaskTool.create(session));
			const fallbackManager = owner.getArtifactManager();
			expect(fallbackManager).toBeTruthy();
			expect(await fallbackManager!.save("task predecessor artifact", "task")).toBe("0");
			expect(await owner.saveArtifact("parent predecessor artifact", "bash")).toBe("1");
			const fallbackRoot = fallbackManager!.dir;
			hookFallbackManager = fallbackManager!;
			hookFallbackRoot = fallbackRoot;

			const ensureOnDisk = vi
				.spyOn(owner, "ensureOnDisk")
				.mockRejectedValueOnce(new Error("injected pre-commit failure"));
			await expect(runtime.switchSession(targetFile)).rejects.toThrow("injected pre-commit failure");
			ensureOnDisk.mockRestore();
			expect(transitionCleanupCount).toBe(0);
			expect(disposalCleanupCount).toBe(0);
			expect(await pathExists(fallbackRoot)).toBe(true);
			expect(owner.getArtifactManager()).toBe(fallbackManager);
			expect(owner.isArtifactManagerAuthorized(fallbackManager!)).toBe(true);
			expect(session.getArtifactManager?.()).toBe(fallbackManager);

			expect(await runtime.switchSession(targetFile)).toBe(true);
			expect(await pathExists(fallbackRoot)).toBe(false);
			expect(transitionCleanupCount).toBe(1);
			expect(disposalCleanupCount).toBe(0);
			const resumedManager = owner.getArtifactManager();
			expect(resumedManager).toBeTruthy();
			expect(resumedManager).not.toBe(fallbackManager);
			expect(resumedManager!.dir).toBe(targetFile.slice(0, -6));
			expect(owner.isArtifactManagerAuthorized(fallbackManager!)).toBe(false);
			expect(owner.isArtifactManagerAuthorized(resumedManager!)).toBe(true);
			expect(session.getArtifactManager?.()).toBe(resumedManager);
			expect(hookObservation).toEqual({
				rootExists: false,
				fallbackAuthorized: false,
				currentManager: resumedManager,
			});

			const context = {
				cwd,
				getArtifactsDir: () => session.getArtifactsDir?.() ?? null,
				getAuthorizedArtifactsDirs: () => session.getAuthorizedArtifactsDirs?.() ?? [],
			};
			expect((await InternalUrlRouter.instance().resolve("artifact://0", context)).content).toBe(
				"persisted before restart",
			);
			expect(await owner.saveArtifact("persisted after resume", "bash")).toBe("1");
			expect((await InternalUrlRouter.instance().resolve("artifact://1", context)).content).toBe(
				"persisted after resume",
			);

			expect(disposalCleanupCount).toBe(0);
			await runtime.dispose();
			expect(disposalCleanupCount).toBe(1);
			runtime = undefined;
			const reopened = await SessionManager.open(targetFile, cwd);
			try {
				const artifactPath = await reopened.getArtifactPath("0");
				expect(artifactPath).toBe(path.join(targetFile.slice(0, -6), "0.read.log"));
				expect(await Bun.file(artifactPath!).text()).toBe("persisted before restart");
			} finally {
				await reopened.close();
			}
		} finally {
			if (runtime) await runtime.dispose();
			authStorage.close();
			await fs.rm(cwd, { recursive: true, force: true });
		}
	});

	it("rejects a lexically nested foreign manager without exact session proof", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("foreign manager rejection output")),
		);
		const foreignRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-lexical-foreign-"));
		const foreignManager = new ArtifactManager(foreignRoot);
		const sessionFile = path.join(foreignRoot, "0-Child.jsonl");
		const session = createSession(sessionFile, `lexical-foreign-${Snowflake.next()}`);
		session.getArtifactsDir = () => null;
		session.getArtifactManager = () => foreignManager;
		session.isArtifactManagerAuthorized = () => false;
		try {
			const resultText = await runDetachedTask(await TaskTool.create(session));
			const outputId = matchAgentOutputId(resultText, "NoSession")?.[1];
			expect(outputId).toBeTruthy();
			expect(await Bun.file(path.join(foreignRoot, `${outputId}.md`)).exists()).toBe(false);
			expect(await Bun.file(path.join(sessionFile.slice(0, -6), `${outputId}.md`)).exists()).toBe(true);
		} finally {
			await session.disposeSession();
			await fs.rm(foreignRoot, { recursive: true, force: true });
		}
	});

	it("does not allocate durable output when session cleanup is unavailable", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("must remain unavailable")),
		);
		const session = createSession(null, `no-cleanup-${Snowflake.next()}`);
		session.registerSessionCleanup = undefined;
		const tool = await TaskTool.create(session);
		const resultText = await runDetachedTask(tool);
		expect(resultText).toContain("Task completed; output artifact unavailable.");
		expect(resultText).not.toContain("agent://");
		expect(session.getArtifactsDir?.()).toBeNull();
	});

	it("namespaces identical task IDs across independent authorized roots", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("independent root output")),
		);
		const firstSession = createSession(null, `root-a-${Snowflake.next()}`);
		const secondSession = createSession(null, `root-b-${Snowflake.next()}`);
		const firstText = await runDetachedTask(await TaskTool.create(firstSession));
		const secondText = await runDetachedTask(await TaskTool.create(secondSession));
		const firstId = matchAgentOutputId(firstText, "NoSession")?.[1];
		const secondId = matchAgentOutputId(secondText, "NoSession")?.[1];
		expect(firstId).toBeTruthy();
		expect(secondId).toBeTruthy();
		expect(firstId).not.toBe(secondId);
		const roots = [firstSession.getArtifactsDir?.(), secondSession.getArtifactsDir?.()].filter(
			(root): root is string => Boolean(root),
		);
		expect(roots).toHaveLength(2);
		for (const id of [firstId!, secondId!]) {
			const resolved = await InternalUrlRouter.instance().resolve(`agent://${id}`, {
				cwd: "/tmp",
				getArtifactsDir: () => null,
				getAuthorizedArtifactsDirs: () => roots,
			});
			expect(resolved.content).toContain("independent root output");
		}
		await Promise.all([firstSession.disposeSession(), secondSession.disposeSession()]);
	});

	it("rolls back durable authorization when cleanup registration throws", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("must not survive cleanup registration failure")),
		);
		const session = createSession(null, `cleanup-throw-${Snowflake.next()}`);
		session.registerSessionCleanup = () => {
			throw new Error("cleanup registry unavailable");
		};
		const resultText = await runDetachedTask(await TaskTool.create(session));
		expect(resultText).toContain("Task completed; output artifact unavailable.");
		expect(matchAgentOutputId(resultText, "NoSession")).toBeNull();
		expect(session.getArtifactsDir?.()).toBeNull();
		expect(session.getAuthorizedArtifactsDirs?.() ?? []).toEqual([]);
	});

	it("keeps a failed-allocation child and its resume non-durable, then retries a later batch", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("output that must remain durable")),
		);
		vi.spyOn(fs, "mkdtemp").mockRejectedValueOnce(new Error("EACCES: permission denied"));

		const session = createSession(null, `alloc-fail-${Snowflake.next()}`);
		const tool = await TaskTool.create(session);
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);
		const execute = async () => {
			const started = await tool.execute("tool-call", {
				agent: "executor",
				tasks: [{ id: "NoSession", description: "produce output", assignment: "Return a result." }],
			} as TaskParams);
			const jobId = started.details?.async?.jobId;
			if (!jobId) throw new Error("Expected detached task job id");
			await manager.waitForAll();
			return manager.getJob(jobId)?.resultText ?? "";
		};

		const failedText = await execute();
		expect(failedText).toContain("Task completed; output artifact unavailable.");
		expect(matchAgentOutputId(failedText, "NoSession")).toBeNull();
		expect(session.getArtifactsDir?.()).toBeNull();

		const record = manager.getSubagentRecords()[0];
		expect(record?.resumable).toBe(true);
		const resumed = manager.resumeSubagent(record!.subagentId, undefined, "continue");
		expect(resumed.ok).toBe(true);
		await manager.waitForAll();
		const resumedText = manager.getJob(resumed.jobId!)?.resultText ?? "";
		expect(resumedText).toContain("Task completed; output artifact unavailable.");
		expect(matchAgentOutputId(resumedText, record!.subagentId)).toBeNull();
		expect(session.getArtifactsDir?.()).toBeNull();

		const retriedText = await execute();
		expect(matchAgentOutputId(retriedText, "NoSession")).toBeTruthy();
		const artifactsDir = session.getArtifactsDir?.();
		expect(artifactsDir).toBeTruthy();
		await manager.dispose({ timeoutMs: 100 });
		await session.disposeSession();
		expect(await pathExists(artifactsDir!)).toBe(false);
	});

	it.each([
		"commit",
		"rollback",
	] as const)("keeps Task output refs portable for queued %s deliveries across fresh and resumed runs", async mode => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TEST_AGENT], projectAgentsDir: null });
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(
			createSessionResult(createYieldingSession("resumed task output")),
		);
		const owner = SessionManager.inMemory("/tmp");
		const session = createSession(null, `portable-ref-${mode}-${Snowflake.next()}`);
		let current = true;
		let activeGate: { prepared: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
		const deliveries: Array<{ result: string; preview?: string; original: string }> = [];
		let manager: AsyncJobManager | undefined;
		manager = new AsyncJobManager({
			captureArtifactOwner: () => () => current,
			onJobComplete: async (_jobId, text, job) => {
				if (!job) throw new Error("Expected a completed Task job");
				const jobManager = manager;
				if (!jobManager) throw new Error("Expected the Task job manager");
				const gate = activeGate;
				if (!gate) throw new Error("Expected a queued delivery gate");
				const delivery = await prepareAsyncDeliveryText(owner, jobManager, job, text, true);
				gate.prepared.resolve();
				await gate.release.promise;
				deliveries.push({ ...delivery(), original: text });
			},
		});
		const activeManager = manager;
		AsyncJobManager.setInstance(activeManager);
		try {
			const tool = await TaskTool.create(session);
			const runDelivery = async (start: () => Promise<string>): Promise<string> => {
				const gate = { prepared: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
				activeGate = gate;
				const jobId = await start();
				await withTimeout(gate.prepared.promise, 5_000, "Task delivery was not prepared");
				current = mode === "rollback";
				gate.release.resolve();
				await withTimeout(activeManager.waitForAll(), 5_000, "Task delivery did not drain");
				return jobId;
			};

			const freshJobId = await runDelivery(async () => {
				const started = await tool.execute("tool-call", {
					agent: "executor",
					tasks: [{ id: "NoSession", description: "produce output", assignment: "Return a result." }],
				} as TaskParams);
				const jobId = started.details?.async?.jobId;
				if (!jobId) throw new Error("Expected detached task job id");
				return jobId;
			});
			const record = activeManager.getSubagentRecords()[0];
			if (!record) throw new Error("Expected a resumable Task record");
			expect(record.resumable).toBe(true);
			current = true;
			const resumedJobId = await runDelivery(async () => {
				const resumed = activeManager.resumeSubagent(record.subagentId, undefined, "continue");
				if (!resumed.ok || !resumed.jobId) throw new Error("Expected resumed Task job");
				return resumed.jobId;
			});

			const freshResult = activeManager.getJob(freshJobId)?.resultText ?? "";
			const resumedResult = activeManager.getJob(resumedJobId)?.resultText ?? "";
			const generatedUri = matchAgentOutputId(freshResult, "NoSession")?.[0];
			if (!generatedUri) throw new Error("Expected generated agent:// output ref");
			expect(resumedResult).toContain('<synopsis ref="agent://');
			expect(deliveries).toHaveLength(2);
			for (const delivery of deliveries) {
				const deliveryUri = delivery.original.match(/<synopsis ref="(agent:\/\/[^"]+)">/)?.[1];
				if (!deliveryUri) throw new Error("Expected generated Task output URI");
				expect(delivery.original).toContain("Task completed; output stored in agent://");
				if (mode === "commit") {
					expect(delivery.result).not.toContain("agent://");
					expect(delivery.result).not.toContain("<synopsis ref=");
					expect(delivery.result).toContain("<synopsis>");
					expect(delivery.result).toContain("<meta lines=");
					expect(delivery.result).toContain("Task completed; output stored in the previous session");
				} else {
					expect(delivery.result).toContain(`<synopsis ref="${deliveryUri}">`);
					expect(delivery.result).toContain(`Task completed; output stored in ${deliveryUri}`);
				}
				expect(delivery.preview ?? "").not.toContain("agent://");
				expect(delivery.preview ?? "").toContain("Task completed; output stored in the previous session");
			}

			const printed = `${generatedUri} printed by model\nhttps://example.com/${generatedUri}`;
			const denied = await prepareAsyncDeliveryText(
				owner,
				activeManager,
				activeManager.getJob(freshJobId),
				`${freshResult}\n${printed}`,
				false,
			);
			const deniedResult = denied().result;
			expect(deniedResult).not.toContain("<synopsis ref=");
			expect(deniedResult).not.toContain(`output stored in ${generatedUri}`);
			expect(deniedResult).toContain(printed);
		} finally {
			await activeManager.dispose({ timeoutMs: 100 });
			await session.disposeSession();
			await owner.close();
		}
	});
});

describe.skipIf(process.platform !== "linux")("task namespace artifact manager rejection", () => {
	afterEach(() => {
		AsyncJobManager.resetForTests();
		InternalUrlRouter.resetForTests();
		vi.restoreAllMocks();
	});

	for (const mode of ["shared", "ensure"] as const) {
		it(`rejects a namespace manager (${mode}) before job registration or session changes`, async () => {
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [TEST_AGENT],
				projectAgentsDir: null,
			});
			const createAgentSession = vi
				.spyOn(sdkModule, "createAgentSession")
				.mockResolvedValue(createSessionResult(createYieldingSession(`namespace ${mode} child must not run`)));
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-namespace-manager-")));
			const parent = new ManagedSessionDescendantStore(managedDirectoryRoot(root), root);
			let manager: ArtifactManager | undefined;
			const jobManager = new AsyncJobManager({ onJobComplete: async () => {} });
			AsyncJobManager.setInstance(jobManager);
			try {
				const binding = await createArtifactNamespace(parent);
				manager = ArtifactManager.openNamespaceManager(parent, binding);
				expect(manager.getManagedStore()).toBeUndefined();
				expect(manager.getManagedRootAuthority()).toBeDefined();
				expect(manager.getManagedSubtreeRootAuthority()).toBeDefined();

				const session = createSession(null, `namespace-${mode}-${Snowflake.next()}`);
				const issued = manager;
				const getManager = () => (mode === "shared" ? issued : null);
				const ensureManager = vi.fn(async () => issued);
				session.getArtifactManager = getManager;
				session.ensureArtifactManager = ensureManager;
				session.isArtifactManagerAuthorized = candidate => candidate === issued;
				const register = vi.spyOn(session, "registerSessionCleanup");
				const rootBefore = (await fs.readdir(root, { recursive: true })).sort();
				const tool = await TaskTool.create(session);

				await expect(
					tool.execute("tool-call", {
						agent: "executor",
						tasks: [{ id: "NoSession", description: "produce output", assignment: "Return a result." }],
					} as TaskParams),
				).rejects.toThrow("Managed task persistence authority is unavailable");

				expect(createAgentSession).not.toHaveBeenCalled();
				expect(jobManager.getSubagentRecords()).toEqual([]);
				expect(jobManager.getJobsSnapshot().jobs).toEqual([]);
				expect((await fs.readdir(root, { recursive: true })).sort()).toEqual(rootBefore);
				expect(register).not.toHaveBeenCalled();
				expect(session.getArtifactManager).toBe(getManager);
				expect(session.getArtifactsDir?.()).toBeNull();
				expect(ensureManager).toHaveBeenCalledTimes(mode === "ensure" ? 1 : 0);
			} finally {
				await jobManager.dispose({ timeoutMs: 1000 });
				manager?.close();
				parent.close();
				await fs.rm(root, { recursive: true, force: true });
			}
		});
	}
});
