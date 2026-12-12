import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AuthStorage } from "@gajae-code/ai";
import { resetAgentDirFromEnvironment, setAgentDir } from "@gajae-code/utils";
import { Settings } from "../src/config/settings";
import { runRootCommand } from "../src/main";
import type { InteractiveMode } from "../src/modes/interactive-mode";
import { initializeExtensions } from "../src/modes/runtime-init";
import { type StartedFixtureBroker, startFixtureBrokerWithLeaseForTest } from "../src/sdk/broker/ensure";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { discoverAuthStorage } from "../src/sdk/session";
import { sessionSubsessions } from "../src/sdk/subsession-bootstrap";
import { resolveStartupAuthConfig } from "../src/session/startup-auth-config";

test("an opted-in unsaved CLI parent observes a hosted child turn and closes the host on disposal", async () => {
	const root = await fs.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", "gjc-subsession-live-"));
	const agentDir = path.join(root, "agent");
	const prompt = `hosted seed ${crypto.randomUUID()}`;
	const answer = `hosted answer ${crypto.randomUUID()}`;
	let seedRequests = 0;
	// Same offline OpenAI stream as sdk-broker-lifecycle-e2e. Keep the seed in flight
	// until the parent has observed the child and started its exact-turn wait.
	const release = Promise.withResolvers<void>();
	const provider = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 60,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (request.method === "GET" && pathname === "/v1/models")
				return Response.json({ data: [{ id: "fixture-model" }] });
			if (request.method !== "POST" || pathname !== "/v1/chat/completions")
				return new Response("Not found", { status: 404 });
			const body = (await request.json()) as { model: string; messages: unknown[] };
			if (body.model !== "fixture-model" || !JSON.stringify(body.messages).includes(prompt))
				return new Response("Unexpected prompt", { status: 400 });
			seedRequests++;
			await release.promise;
			const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
				`data: ${JSON.stringify({
					id: "fixture-completion",
					object: "chat.completion.chunk",
					created: 1,
					model: "fixture-model",
					choices: [{ index: 0, delta, finish_reason: finishReason }],
				})}\n\n`;
			return new Response(
				`${chunk({ role: "assistant", content: answer }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	const previous = new Map<string, string | undefined>();
	let fixture: StartedFixtureBroker | undefined;
	let storage: AuthStorage | undefined;
	try {
		for (const key of [
			"GJC_AGENT_DIR",
			"GJC_CODING_AGENT_DIR",
			"GJC_STATE_ROOT",
			"GJC_SDK_DISABLE",
			"GJC_SDK_SESSION_COMMAND",
			"GJC_SDK_TEST_IN_MEMORY_SESSION",
			"GJC_AUTH_BROKER_URL",
			"GJC_AUTH_BROKER_TOKEN",
			"GJC_NOTIFICATIONS",
			"GJC_NOTIFICATIONS_TOKEN",
		]) {
			previous.set(key, process.env[key]);
			delete process.env[key];
		}
		process.env.GJC_AGENT_DIR = agentDir;
		// The CLI model registry uses the process-wide directory resolver, not scoped Settings.
		setAgentDir(agentDir);
		await fs.mkdir(agentDir, { mode: 0o700 });
		await fs.writeFile(
			path.join(agentDir, "config.yml"),
			"async:\n  enabled: true\nmarketplace:\n  autoUpdate: off\n",
		);
		// A models.yml apiKey is a runtime override, not transferable persisted auth.
		await fs.writeFile(
			path.join(agentDir, "models.yml"),
			`providers:\n  fixture:\n    baseUrl: http://127.0.0.1:${provider.port}/v1\n    credential: store\n    api: openai-completions\n    models:\n      - id: fixture-model\n        name: Fixture Model\n        contextWindow: 32768\n        maxTokens: 4096\n`,
		);
		const auth = await discoverAuthStorage(agentDir, await resolveStartupAuthConfig(agentDir));
		storage = auth;
		await auth.set("fixture", { type: "api_key", key: "fixture-key" });
		fixture = await startFixtureBrokerWithLeaseForTest({ agentDir, env: { ...process.env } });
		const live = async (id: string) =>
			(await new SessionIndex(agentDir).open())
				.listSessionIdentities()
				.some(row => row.sessionId === id && row.live && row.endpointGeneration > 0);
		const stop = new Error("end interactive fixture");
		let childId: string | undefined;
		// Only replace the terminal paint/input loop. The CLI must establish the exact
		// interactive options, registration extension and persisted store pair itself.
		const parent = runRootCommand(
			{
				messages: [],
				fileArgs: [],
				unknownFlags: new Map(),
				cwd: root,
				noSession: true,
				allowPersistedChildren: true,
				model: "fixture/fixture-model",
				noSkills: true,
				noRules: true,
				noLsp: true,
			},
			["--no-session", "--allow-persisted-children", "--model", "fixture/fixture-model"],
			{
				settings: await Settings.loadForScope({ agentDir, cwd: root }),
				resolveStartupAuthConfig,
				discoverAuthStorage: async () => auth,
				stdinIsTTY: true,
				suppressProcessExit: true,
				startupUpdate: { check: async () => undefined },
				readPipedInput: async () => undefined,
				runStartupCredentialAutoImportIfNeeded: async () => undefined,
				getChangelogForDisplay: async () => undefined,
				createInteractiveMode: ({ session }) =>
					({
						async init() {
							await initializeExtensions(session, {
								reportSendError: (_, error) => {
									throw error;
								},
								reportRuntimeError: error => {
									throw error;
								},
							});
							expect(session.sessionManager.getSessionFile()).toBeUndefined();
							const service = sessionSubsessions(session);
							if (!service) throw new Error("Interactive parent did not bind the subsession service");
							const child = await service.spawn({ requestKey: "live-seed", prompt });
							childId = child.sessionId;
							expect(childId).not.toBe(session.sessionManager.getSessionId());
							expect(await live(childId)).toBe(true);
							expect(service.list().children).toEqual([child]);
							const terminal = service.wait(child.handle, child.initialTurn, 30_000);
							release.resolve();
							expect(await terminal).toMatchObject({
								status: "terminal",
								result: { ...child.initialTurn, status: "terminal_ok", content: { text: answer } },
							});
							expect(seedRequests).toBe(1);
							expect((await service.read(child.handle)).entries.some(entry => entry.text.includes(answer))).toBe(
								true,
							);
							await session.dispose();
							expect(sessionSubsessions(session)).toBeUndefined();
							expect(service.list().children[0]?.hostState).toBe("closed");
							throw stop;
						},
					}) as unknown as InteractiveMode,
			},
		);
		try {
			await parent;
			throw new Error("Interactive fixture exited before verifying disposal");
		} catch (error) {
			if (error !== stop) throw error;
		}
		if (!childId) throw new Error("No child was admitted");
		expect(await live(childId)).toBe(false);
	} finally {
		release.resolve();
		try {
			await fixture?.lease.close();
		} finally {
			provider.stop(true);
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			resetAgentDirFromEnvironment();
			storage?.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	}
}, 90_000);
