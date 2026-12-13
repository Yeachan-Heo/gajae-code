import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel, z } from "@gajae-code/ai";
import { createMockModel, type MockResponse } from "@gajae-code/ai/providers/mock";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AgentSession, type AgentSessionEvent } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { MemorySessionStorage } from "../../src/session/session-storage";

/**
 * A real tool, manager and agent loop; gates replace subprocess timing and provider latency.
 * `before` are provider answers given ahead of the one that launches the awaited job.
 */
export async function awaitedJobSession(before: MockResponse[] = []) {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "awaited-host-"));
	const auth = await AuthStorage.create(path.join(cwd, "auth.db"));
	auth.setRuntimeApiKey("anthropic", "test-key");
	const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
	const settings = Settings.isolated();
	settings.set("todo.reminders", false);
	const done = Promise.withResolvers<string>();
	const waiting = Promise.withResolvers<void>();
	const continued = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const manager = new AsyncJobManager({ onJobComplete: async () => {} });
	let jobId = "";
	const mock = createMockModel({
		responses: [...before, { content: [{ type: "toolCall", name: "launch", arguments: {} }] }],
		handler: async () => {
			continued.resolve();
			await finish.promise;
			return { content: ["CONTINUATION-FINISHED"] };
		},
	});
	const agent = new Agent({
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
			systemPrompt: ["test"],
			tools: [
				{
					name: "launch",
					label: "Launch",
					description: "Launch an awaited persistent monitor without a timeout",
					parameters: z.object({}),
					execute: async () => {
						jobId = manager.register(
							"bash",
							"persistent monitor",
							({ signal }) => {
								signal.addEventListener("abort", () => done.resolve("JOB-CANCELLED"), { once: true });
								return done.promise;
							},
							{ await: true, metadata: { monitor: true } },
						);
						return { content: [{ type: "text", text: `Started ${jobId}` }] };
					},
				},
			],
		},
		streamFn: mock.stream,
		convertToLlm,
	});
	const storage = new MemorySessionStorage();
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(cwd, storage),
		settings,
		modelRegistry: registry,
		ownedAsyncJobManager: manager,
		skills: [
			{
				name: "held-fixture",
				description: "Launch a dependency",
				filePath: path.join(cwd, "SKILL.md"),
				baseDir: cwd,
				source: "test",
				content: "Launch the awaited job and report its outcome.",
			},
		],
	});
	session.yieldQueue.register<{ generation: string; result: string }>("async-result", {
		deliverAtStepBoundary: () => true,
		build: entries => {
			for (const entry of entries) manager.releaseDeliveryClaim(entry.generation);
			return {
				role: "custom",
				customType: "async-result",
				content: entries.map(entry => entry.result).join("\n"),
				display: false,
				timestamp: Date.now(),
			};
		},
	});
	const events: AgentSessionEvent[] = [];
	session.subscribe(event => {
		events.push(event);
		if (event.type === "notice" && event.source === "awaited-jobs-wait") waiting.resolve();
	});
	return {
		session,
		storage,
		manager,
		mock,
		events,
		waiting: waiting.promise,
		continued: continued.promise,
		job: () => manager.getJob(jobId)!,
		complete: () => done.resolve("EXACT-ONCE-OUTCOME"),
		finish: () => finish.resolve(),
		async cancelTurn() {
			const handle = session.activePromptHandle;
			if (!handle) throw new Error("Expected a held active prompt");
			return await session.abortPromptAndWait(handle, { graceMs: 1_000, terminal: { scope: "turn" } });
		},
		async dispose() {
			done.resolve("cleanup");
			finish.resolve();
			await session.dispose();
			registry.dispose();
			auth.close();
			await fs.rm(cwd, { recursive: true, force: true });
		},
	};
}
