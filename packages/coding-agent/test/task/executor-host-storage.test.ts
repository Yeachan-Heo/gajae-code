import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEvent } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai";
import { getAgentDir, setAgentDir } from "@gajae-code/utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { kNoAuth } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { LoadExtensionsResult } from "../../src/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "../../src/sdk";
import * as sdkModule from "../../src/sdk";
import type { AgentSession, AgentSessionEvent } from "../../src/session/agent-session";
import {
	HOST_SESSION_STORAGE_MODULE_ENV,
	type HostSessionStorage,
	loadHostSessionStorage,
	resetHostSessionStorageForTests,
} from "../../src/session/host-session-storage";
import type { SessionManager } from "../../src/session/session-manager";
import { runSubprocess } from "../../src/task/executor";
import type { AgentDefinition } from "../../src/task/types";
import { EventBus } from "../../src/utils/event-bus";
import { HOST_STORE_KEY } from "../fixtures/host-session-storage-module";

const originalAgentDir = getAgentDir();
const cleanupRoots: string[] = [];

function createSuccessfulSession(): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "host stored child" }],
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
	const emit = (event: AgentEvent) => {
		for (const listener of listeners) listener(event);
	};
	return {
		state: { messages: [message] },
		agent: { state: { systemPrompt: ["test"] } },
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
			emit({ type: "message_end", message });
			emit({
				type: "tool_execution_end",
				toolCallId: "yield-call",
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { stored: true } },
				},
				isError: false,
			});
			emit({ type: "agent_end", messages: [message], stopReason: "completed" });
		},
		waitForIdle: async () => {},
		getLastAssistantMessage: () => message,
		abort: async () => {},
		dispose: async () => {},
	} as unknown as AgentSession;
}

function createSessionResult(session: AgentSession): CreateAgentSessionResult {
	return {
		session,
		extensionsResult: {} as unknown as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	};
}

const agent: AgentDefinition = {
	name: "executor",
	description: "test executor",
	systemPrompt: "test",
	source: "bundled",
};

function runOptions(cwd: string, agentDir: string, sessionFile: string) {
	return {
		cwd,
		agentDir,
		agent,
		task: "host storage child",
		index: 0,
		id: "0-HostChild",
		subagentId: "0-HostChild",
		parentSessionId: "parent-session",
		sessionFile,
		settings: Settings.isolated(),
		modelRegistry: {
			refresh: async () => {},
			getAvailable: () => [],
			getApiKey: async () => kNoAuth,
		} as unknown as import("../../src/config/model-registry").ModelRegistry,
		enableLsp: false,
	};
}

describe("durable subagent transcripts with a host session store", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		const manager = AsyncJobManager.instance();
		if (manager) await manager.dispose({ timeoutMs: 100 });
		AsyncJobManager.setInstance(undefined);
		setAgentDir(originalAgentDir);
		delete process.env[HOST_SESSION_STORAGE_MODULE_ENV];
		resetHostSessionStorageForTests();
		(globalThis as unknown as Record<symbol, unknown>)[HOST_STORE_KEY] = undefined;
		await Promise.all(cleanupRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
	});

	it("opens the child transcript through a propagated HostSessionStorage", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-host-storage-"));
		cleanupRoots.push(root);
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(cwd, { recursive: true });
		setAgentDir(agentDir);
		const moduleFile = path.join(import.meta.dir, "..", "fixtures", "host-session-storage-module.ts");
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = moduleFile;
		resetHostSessionStorageForTests();
		(globalThis as unknown as Record<symbol, unknown>)[HOST_STORE_KEY] = undefined;
		const storage = await loadHostSessionStorage(undefined, { brokerVerifiedModule: moduleFile });
		if (!storage) throw new Error("Expected the host session store to load");
		const sessionFile = path.join(agentDir, "sessions", "child.jsonl");
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);
		let seenManager: SessionManager | undefined;
		const spy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			seenManager = options?.sessionManager;
			return createSessionResult(createSuccessfulSession());
		});

		try {
			const result = await runSubprocess({
				...runOptions(cwd, agentDir, sessionFile),
				hostSessionStorage: storage as HostSessionStorage,
			});

			expect(result.exitCode).toBe(0);
			expect(result.error).toBeUndefined();
			expect(spy).toHaveBeenCalledTimes(1);
			expect(seenManager?.getHostSessionStorage()).toBe(storage as HostSessionStorage);
			expect(storage.existsSync(sessionFile)).toBe(true);
			expect(storage.readTextSync(sessionFile)).toContain('"type":"session"');
			expect(await fs.stat(sessionFile).catch(() => null)).toBeNull();
		} finally {
			await seenManager?.close();
		}
	});

	it("fails closed instead of selecting FileSessionStorage when a configured provider is not propagated", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-host-storage-missing-"));
		cleanupRoots.push(root);
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(cwd, { recursive: true });
		setAgentDir(agentDir);
		const moduleFile = path.join(import.meta.dir, "..", "fixtures", "host-session-storage-module.ts");
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = moduleFile;
		resetHostSessionStorageForTests();
		const sessionFile = path.join(agentDir, "sessions", "child.jsonl");
		const spy = vi.spyOn(sdkModule, "createAgentSession");
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);

		const result = await runSubprocess(runOptions(cwd, agentDir, sessionFile));

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("refusing to open its transcript with FileSessionStorage");
		expect(spy).not.toHaveBeenCalled();
		expect(await fs.stat(sessionFile).catch(() => null)).toBeNull();
	});

	it("fails closed instead of selecting FileSessionStorage for staged preflight publication", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-task-host-storage-staged-"));
		cleanupRoots.push(root);
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(cwd, { recursive: true });
		setAgentDir(agentDir);
		const moduleFile = path.join(import.meta.dir, "..", "fixtures", "host-session-storage-module.ts");
		process.env[HOST_SESSION_STORAGE_MODULE_ENV] = moduleFile;
		resetHostSessionStorageForTests();
		(globalThis as unknown as Record<symbol, unknown>)[HOST_STORE_KEY] = undefined;
		const storage = await loadHostSessionStorage(undefined, { brokerVerifiedModule: moduleFile });
		if (!storage) throw new Error("Expected the host session store to load");
		const sessionFile = path.join(agentDir, "sessions", "child.jsonl");
		const spy = vi.spyOn(sdkModule, "createAgentSession");
		const manager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(manager);

		const result = await runSubprocess({
			...runOptions(cwd, agentDir, sessionFile),
			hostSessionStorage: storage as HostSessionStorage,
			preflightDurable: true,
			autoroutingAttemptId: "host-staged-attempt",
		});

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("staged preflight publication");
		expect(spy).not.toHaveBeenCalled();
		expect(await fs.stat(sessionFile).catch(() => null)).toBeNull();
		expect(storage.existsSync(sessionFile)).toBe(false);
	});
});
