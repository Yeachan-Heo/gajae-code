import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type AssistantMessage,
	AuthStorage,
	getBundledModel,
	type Model,
	SqliteAuthCredentialStore,
} from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { hookFetch, TempDir } from "@gajae-code/utils";
import { YAML } from "bun";
import { createEmbeddedAgentSession } from "../src/sdk";

function rateLimited(model: Model) {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "rate limit exceeded",
			errorStatus: 429,
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "error", reason: "error", error: message });
	});
	return stream;
}

for (const scenario of [
	"targetless startup",
	"smol role cycle",
	"smol chain after an unavailable head",
	"cycle outside role order",
	"cycle through pi/default outside role order",
	"fallback after 429",
	"fallback through pi/default after 429",
] as const) {
	test(`embedded ${scenario} leaves unused OAuth providers untouched`, async () => {
		using root = TempDir.createSync("@gjc-embedded-role-discovery-");
		const cwd = path.join(root.path(), "project");
		const agentDir = path.join(root.path(), "agent");
		await Promise.all([fs.mkdir(cwd), fs.mkdir(agentDir)]);
		const primary = getBundledModel("openai", "gpt-4o-mini");
		if (!primary) throw new Error("Expected bundled primary model");
		const primarySelector = `${primary.provider}/${primary.id}`;
		const secondary = { provider: "embedded-secondary", id: "cold-model" };
		const selector = `${secondary.provider}/${secondary.id}`;
		const modelRoles = {
			"targetless startup": {},
			"cycle outside role order": { slow: "openai/gpt-4o", smol: selector },
			"cycle through pi/default outside role order": {
				default: selector,
				slow: "openai/gpt-4o",
				smol: "pi/default",
			},
			"smol role cycle": { default: primarySelector, smol: selector, slow: "embedded-unrelated/other" },
			"smol chain after an unavailable head": {
				default: primarySelector,
				smol: ["unknown-provider/unavailable", selector],
				slow: "embedded-unrelated/other",
			},
			"fallback after 429": { default: [primarySelector, selector] },
			"fallback through pi/default after 429": {
				default: [selector, "embedded-unrelated/other"],
			},
		}[scenario];
		await Bun.write(
			path.join(agentDir, "config.yml"),
			YAML.stringify({
				modelRoles,
				fallback: { maxAttempts: 1 },
				retry: { baseDelayMs: 1 },
				compaction: { enabled: false },
			}),
		);
		const renewals: string[] = [];
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const providers = Object.fromEntries(
			[secondary.provider, "embedded-unrelated"].map(provider => {
				const origin = `https://${provider}.example.test`;
				store.upsertAuthCredentialForProvider(provider, {
					type: "oauth",
					origin,
					access: `${provider}-expired`,
					refresh: `${provider}-refresh`,
					expires: Date.now() - 60_000,
				});
				return [
					provider,
					{
						baseUrl: `${origin}/v1`,
						api: "openai-responses",
						discovery: { type: "openai-models-list" },
						models: [],
					},
				];
			}),
		);
		await Bun.write(path.join(agentDir, "models.yml"), YAML.stringify({ providers }));
		const authStorage = new AuthStorage(store, {
			refreshOAuthCredential: async (provider, _id, credential) => {
				renewals.push(provider);
				return { ...credential, access: `${provider}-fresh`, expires: Date.now() + 3_600_000 };
			},
		});
		const requests: string[] = [];
		const catalog = `https://${secondary.provider}.example.test/v1/models`;
		using _fetch = hookFetch((input, init) => {
			const url = String(input);
			requests.push(url);
			const bearer = new Headers(init?.headers).get("Authorization");
			if (url !== catalog || bearer !== `Bearer ${secondary.provider}-fresh`)
				return new Response(null, { status: 401 });
			return Response.json({ data: [{ id: secondary.id }] });
		});
		try {
			await authStorage.reload();
			authStorage.setRuntimeApiKey(primary.provider, "synthetic-primary-key");
			const embedded = await createEmbeddedAgentSession({
				cwd,
				agentDir,
				authStorage,
				model: scenario === "targetless startup" ? undefined : primary,
				storage: { persist: false },
				systemPrompt: ["Trusted prompt"],
				trustedPromptOnly: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				slashCommands: [],
			});
			const { session } = embedded;
			try {
				expect(renewals).toEqual([]);
				expect(requests).toEqual([]);
				if (scenario === "targetless startup") {
					expect(session.model?.provider).toBe(primary.provider);
					return;
				}
				expect(session.model).toMatchObject({ provider: primary.provider, id: primary.id });
				if (scenario !== "fallback after 429" && scenario !== "fallback through pi/default after 429") {
					const order =
						scenario === "cycle outside role order" || scenario === "cycle through pi/default outside role order"
							? ["slow", "smol"]
							: ["default", "smol", "slow"];
					const result = await session.cycleRoleModels(order, { temporary: true });
					expect(result).toMatchObject({ role: "smol", model: secondary });
					expect(session.model).toMatchObject(secondary);
				} else {
					if (scenario === "fallback through pi/default after 429") {
						session.setConfiguredModelChain("default", [primarySelector, "pi/default"], "model-selection");
					}
					const calls: string[] = [];
					const success = createMockModel({ responses: [{ content: ["Fallback accepted"] }] });
					session.agent.streamFn = (model, context, options) => {
						calls.push(`${model.provider}/${model.id}`);
						return model.provider === primary.provider
							? rateLimited(model)
							: success.stream(model, context, options);
					};
					await session.prompt("Use the configured fallback");
					await session.waitForIdle();
					expect(calls).toEqual([primarySelector, selector]);
					expect(session.messages.at(-1)).toMatchObject({
						role: "assistant",
						content: [{ type: "text", text: "Fallback accepted" }],
						stopReason: "stop",
					});
				}
				expect(renewals).toEqual([secondary.provider]);
				expect(requests).toEqual([catalog]);
			} finally {
				await session.dispose();
				await embedded.releaseResources();
			}
		} finally {
			authStorage.close();
		}
	});
}
