/**
 * SL-7: when a confined parent has no managed store (--no-session) and the task
 * carries neither `managedPersistence` nor an explicit `sessionFile`, the executor's
 * fallback must open an in-memory session manager. Before the fix, the confined
 * branch called `SessionManager.create(..., "exempt", true)`, which persists to the
 * managed store even though the parent has none — polluting `--continue` and the
 * picker, and defeating `--no-session`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEvent } from "@gajae-code/agent-core";
import type { AssistantMessage } from "@gajae-code/ai";
import { AsyncJobManager } from "../../src/async/job-manager";
import { kNoAuth } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { LoadExtensionsResult } from "../../src/extensibility/extensions/types";
import type { CreateAgentSessionResult } from "../../src/sdk";
import * as sdkModule from "../../src/sdk";
import type { AgentSession, AgentSessionEvent } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { runSubprocess } from "../../src/task/executor";
import type { AgentDefinition } from "../../src/task/types";
import { EventBus } from "../../src/utils/event-bus";

const roots: string[] = [];

const agent: AgentDefinition = {
	name: "worker",
	description: "test worker",
	systemPrompt: "test",
	tools: ["yield"],
	source: "bundled",
};

const modelRegistry = {
	refresh: async () => {},
	getAvailable: () => [],
	getApiKey: async () => kNoAuth,
} as unknown as import("../../src/config/model-registry").ModelRegistry;

function message(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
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

/** Minimal mock AgentSession whose single prompt yields a trivial result. */
function createTrivialSession(): AgentSession {
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const emit = (event: AgentEvent) => {
		for (const listener of listeners) listener(event);
	};
	const msg = message();
	return {
		state: { messages: [] },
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
			emit({ type: "message_end", message: msg });
			emit({
				type: "tool_execution_end",
				toolCallId: "yield-call",
				toolName: "yield",
				result: { content: [{ type: "text", text: "Result submitted" }], details: { status: "success", data: {} } },
				isError: false,
			});
			emit({ type: "agent_end", messages: [msg], stopReason: "completed" });
		},
		waitForIdle: async () => {},
		getLastAssistantMessage: () => msg,
		abort: async () => {},
		dispose: async () => {},
	} as unknown as AgentSession;
}

function createSessionResult(session: AgentSession): CreateAgentSessionResult {
	return {
		session,
		extensionsResult: {} as LoadExtensionsResult,
		setToolUIContext: () => {},
		eventBus: new EventBus(),
	};
}

async function tempRoot(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-confined-fallback-"));
	roots.push(root);
	return root;
}

beforeEach(() => {
	AsyncJobManager.setInstance(new AsyncJobManager({ onJobComplete: async () => {} }));
});

afterEach(async () => {
	vi.restoreAllMocks();
	const manager = AsyncJobManager.instance();
	if (manager) await manager.dispose({ timeoutMs: 100 });
	AsyncJobManager.setInstance(undefined);
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe("confined task child with no managed store", () => {
	it("falls back to an in-memory session manager, never a managed-store create", async () => {
		const root = await tempRoot();
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue(createSessionResult(createTrivialSession()));
		const createSpy = vi.spyOn(SessionManager, "create");
		const inMemorySpy = vi.spyOn(SessionManager, "inMemory");

		const result = await runSubprocess({
			cwd: root,
			agent,
			task: "confined fallback fixture",
			index: 0,
			id: "0-ConfinedFallback",
			subagentId: "0-ConfinedFallback",
			// No artifactsDir and no sessionFile: `subtaskSessionFile` stays undefined, so the
			// executor's local `sessionFile` is null and the open falls through to the branch
			// under test. (With artifactsDir set, the executor defaults sessionFile to
			// `<artifactsDir>/<id>.jsonl` and takes the SessionManager.open path instead.)
			sessionFile: null,
			settings: Settings.isolated(),
			modelRegistry,
			enableLsp: false,
			// No managedPersistence, no sessionFile, no parentArtifactManager: this is the
			// fallback branch. A confined parent (parentFilesystemRoot set) must still go
			// in-memory, not to the managed store.
			parentFilesystemRoot: root,
		});

		expect(result.exitCode).toBe(0);
		expect(inMemorySpy).toHaveBeenCalledWith(root);
		// The pre-fix confined branch persisted via SessionManager.create(..., "exempt", true).
		expect(createSpy).not.toHaveBeenCalled();
	});
});
