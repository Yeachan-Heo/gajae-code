import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "../../config/model-registry";
import { Settings } from "../../config/settings";
import { ExtensionRunner } from "../../extensibility/extensions/runner";
import { AgentRegistry } from "../../registry/agent-registry";
import { AgentSession } from "../../session/agent-session";
import { AuthStorage } from "../../session/auth-storage";
import { SessionManager } from "../../session/session-manager";
import { ADDITION_MARKER } from "./behavior";
import { SPECIALIST_REPLY } from "./source";

for (const id of ["gpt-6.2-astra", "gpt-6.3-astra"]) {
	for (const role of ["main", "sub"] as const) {
		for (const withExtensions of [false, true]) {
			test(`${id} ${role} session applies the overlay after ${withExtensions ? "extension" : "baseline"} prompts on each turn`, async () => {
				const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gpt62-overlay-"));
				const auth = await AuthStorage.create(path.join(cwd, "auth.db"));
				let session: AgentSession | undefined;
				let hook: { mockRestore(): void } | undefined;
				try {
					const mock = createMockModel({ responses: [{ content: ["Done"] }, { content: ["Done again"] }] });
					const model = { ...mock.model, id };
					auth.setRuntimeApiKey(model.provider, "test-key");
					const prompts: string[][] = [];
					const agent = new Agent({
						getApiKey: () => "test-key",
						initialState: { model, systemPrompt: ["Baseline prompt"], tools: [], messages: [] },
						streamFn: (selected, context, options) => {
							prompts.push([...agent.state.systemPrompt]);
							return mock.stream(selected, context, options);
						},
					});
					const manager = SessionManager.inMemory(cwd);
					const registry = new ModelRegistry(auth);
					const settings = Settings.isolated({ "compaction.enabled": false, "contextPromotion.enabled": false });
					const extensions = withExtensions
						? new ExtensionRunner(
								[],
								{ flagValues: new Map(), pendingProviderRegistrations: [] } as never,
								cwd,
								manager,
								registry,
								{ kind: role, taskDepth: 0, ...(role === "sub" ? { currentAgentType: "executor" } : {}) },
								settings,
							)
						: undefined;
					if (extensions) {
						hook = spyOn(extensions, "emitBeforeAgentStart").mockResolvedValue({
							systemPrompt: ["Extension override"],
						});
					}
					const agents = new AgentRegistry();
					agents.register({ id: "test-agent", displayName: "Test", kind: role, session: null });
					session = new AgentSession({
						agent,
						sessionManager: manager,
						settings,
						modelRegistry: registry,
						extensionRunner: extensions,
						agentRegistry: withExtensions ? undefined : agents,
						agentId: "test-agent",
						taskDepth: 0,
					});
					await session.prompt("First request");
					await session.prompt("Second request");
					expect(prompts).toHaveLength(2);
					for (const prompt of prompts) {
						expect(prompt.filter(block => block.includes(ADDITION_MARKER))).toHaveLength(1);
						if (withExtensions) expect(prompt[0]).toBe("Extension override");
						const overlay = prompt.at(-1)!;
						expect(overlay.startsWith(ADDITION_MARKER)).toBe(true);
						if (role === "sub") {
							expect(overlay).toContain(SPECIALIST_REPLY);
							expect(overlay).not.toContain("Deliver the outcome requested");
						} else {
							expect(overlay).toContain("Deliver the outcome requested");
							expect(overlay).not.toContain(SPECIALIST_REPLY);
						}
					}
				} finally {
					hook?.mockRestore();
					await session?.dispose();
					auth.close();
					await fs.rm(cwd, { recursive: true, force: true });
				}
			});
		}
	}
}
