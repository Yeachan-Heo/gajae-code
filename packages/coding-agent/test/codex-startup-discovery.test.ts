import { describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@gajae-code/ai/core";
import { hookFetch, TempDir } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentSession } from "../src/sdk/session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

function codexResponse(step: number): Response {
	const item =
		step === 1
			? {
					type: "function_call",
					name: "read",
					id: "fc_1",
					call_id: "call_1",
					status: "completed",
					arguments: JSON.stringify({ path: "note.txt" }),
				}
			: {
					type: "message",
					role: "assistant",
					id: "msg_2",
					status: "completed",
					content: [{ type: "output_text", text: "Done.", annotations: [] }],
				};
	const id = `resp_${step}`;
	const events = [
		{ type: "response.created", response: { id } },
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id, status: "completed", output: [item] } },
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

describe("Codex startup discovery", () => {
	for (const change of [
		"limits",
		"endpoint",
		"disabled",
		"switch",
		"switch-endpoint",
		"switch-late",
		"switch-republished",
		"switch-before-resume",
		"switch-settled",
	] as const) {
		test(`first tool turn waits for the scoped catalog: ${change}`, async () => {
			using tmp = TempDir.createSync("gjc-startup-codex-");
			const cwd = tmp.path();
			await Bun.write(path.join(cwd, "note.txt"), "startup catalog fixture\n");
			const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
			authStorage.setRuntimeApiKey("openai-codex", "test-key");
			const switching = change.startsWith("switch");
			if (switching) authStorage.setRuntimeApiKey("openai", "test-key");
			const settings = Settings.isolated({ "compaction.enabled": false, "providers.openaiWebsockets": "off" });
			const registry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"), settings, {
				agentDir: cwd,
				automaticRefresh: false,
			});
			const sent: string[] = [];
			using _requests = hookFetch((input, init) => {
				const url = new URL(input instanceof Request ? input.url : String(input));
				if (url.hostname === "registry.npmjs.org") return Response.json({ version: "0.153.4" });
				if (!url.pathname.endsWith("/responses")) return new Response(null, { status: 404 });
				if (switching && url.hostname === "api.openai.com") return codexResponse(0);
				sent.push(String(init?.body));
				return codexResponse(sent.length);
			});
			const model = registry.find("openai-codex", "gpt-6.3-astra")!;
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				authStorage,
				modelRegistry: registry,
				model: switching ? registry.find("openai", "gpt-6.3-astra")! : model,
				settings,
				sessionManager: SessionManager.inMemory(cwd),
				toolNames: ["read"],
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
			});
			const release = Promise.withResolvers<void>();
			try {
				const joined = Promise.withResolvers<void>();
				const discovered: Model = {
					...model,
					name: "Discovered Astra",
					contextWindow: model.contextWindow - 1024,
					thinking: { ...model.thinking!, defaultLevel: undefined },
				};
				if (model.wireModelId === undefined) delete discovered.wireModelId;
				if (change === "endpoint" || change === "switch-endpoint")
					discovered.baseUrl = "https://other.example.test";
				let row: Model | undefined = model;
				using _refresh = vi.spyOn(registry, "refresh").mockImplementation(async () => {
					await release.promise;
					row = change === "disabled" ? undefined : discovered;
				});
				const originalLookup = registry.getCurrentModelRow.bind(registry);
				using _row = vi
					.spyOn(registry, "getCurrentModelRow")
					.mockImplementation((provider, id, scope, options) =>
						provider === model.provider && id === model.id && scope === session.credentialSessionId
							? row
							: originalLookup(provider, id, scope, options),
					);
				const republished = { ...discovered, contextWindow: discovered.contextWindow - 512 };
				const owned = registry.isCatalogModel.bind(registry);
				using _owned = vi
					.spyOn(registry, "isCatalogModel")
					.mockImplementation(
						candidate => candidate === discovered || candidate === republished || owned(candidate),
					);
				if (change !== "switch-late")
					registry.refreshInBackground("online-if-uncached", session.credentialSessionId);
				if (switching) {
					await session.prompt("Say hello.");
					expect(session.messages.at(-1)).toMatchObject({
						role: "assistant",
						provider: "openai",
						stopReason: "stop",
					});
					if (change === "switch-settled") {
						// The switch can still install a row captured before discovery published.
						const settled = registry.pendingStartupDiscovery(session.credentialSessionId);
						release.resolve();
						await settled;
						while (registry.pendingStartupDiscovery(session.credentialSessionId)) await Promise.resolve();
					}
					await session.setModel(model);
					if (change === "switch-late") row = discovered;
				}
				expect(registry.pendingStartupDiscovery("another-session")).toBeUndefined();
				const pending = registry.pendingStartupDiscovery.bind(registry);
				if (change === "switch-before-resume") {
					// A previously registered waiter can republish before the prompt's await resumes.
					void pending(session.credentialSessionId)!.then(() => {
						row = republished;
						void registry.refreshStatic({ force: true });
					});
				}
				using _joined = vi.spyOn(registry, "pendingStartupDiscovery").mockImplementation(scope => {
					const wait = pending(scope);
					if (wait) joined.resolve();
					return wait;
				});
				// A later configuration publication can win the consumer lease after discovery settled.
				const lease = registry.withConsumerLease.bind(registry);
				using _lease = vi.spyOn(registry, "withConsumerLease").mockImplementation((body, signal) => {
					if (change === "switch-republished" && row === discovered) row = republished;
					return lease(body, signal);
				});
				const prompt = session.prompt("Read note.txt.");
				await Promise.race([joined.promise, prompt]);
				if (change !== "switch-settled" && change !== "switch-late") {
					// The first Codex turn must stay blocked while discovery is unpublished.
					expect(await Promise.race([prompt.then(() => "sent"), Bun.sleep(250).then(() => "waiting")])).toBe(
						"waiting",
					);
					expect(sent).toHaveLength(0);
				}
				release.resolve();
				if (change === "disabled") {
					await expect(prompt).rejects.toMatchObject({ code: "model_unavailable" });
					expect(sent).toHaveLength(0);
				} else {
					await prompt;
					expect(session.model).toBe(row);
					expect(session.model).not.toBe(model);
					expect(sent).toHaveLength(2);
					expect(sent[1]).toContain("startup catalog fixture");
					expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
				}
			} finally {
				release.resolve();
				await session.dispose();
				await registry.dispose();
				authStorage.close();
			}
		});
	}
});
