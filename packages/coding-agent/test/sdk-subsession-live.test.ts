import { expect, test } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@gajae-code/ai";
import { resetAgentDirFromEnvironment, setAgentDir } from "@gajae-code/utils";
import { Settings } from "../src/config/settings";
import { runRootCommand } from "../src/main";
import type { InteractiveMode } from "../src/modes/interactive-mode";
import { initializeExtensions } from "../src/modes/runtime-init";
import { type StartedFixtureBroker, startFixtureBrokerWithLeaseForTest } from "../src/sdk/broker/ensure";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { createSpawnSubstrateProvider } from "../src/sdk/broker/spawn-substrate";
import { discoverAuthStorage } from "../src/sdk/session";
import { sessionSubsessions } from "../src/sdk/subsession-bootstrap";
import type { SubsessionReceipt } from "../src/sdk/subsession-service";
import { resolveStartupAuthConfig } from "../src/session/startup-auth-config";
import { createFixtureBrokerEnvironment } from "./helpers/fixture-broker-cleanup";

test("Linux managed launch adds only user bus discovery to a restricted hosted environment", async () => {
	const bus = { XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };
	const inheritedEnv = { HOME: "/fixture" };
	let observed: NodeJS.ProcessEnv | undefined;
	const provider = createSpawnSubstrateProvider({
		platform: "linux",
		env: { ...bus, UNRELATED: "not inherited" },
		selectMultiplexer: () => "tmux",
		launchManaged: (_spec, env) => {
			observed = env;
			throw new Error("unverified managed launch");
		},
	});
	const result = await provider.launch({ childSessionId: "child", cwd: "/fixture", argv: ["gjc"], inheritedEnv });
	expect(observed).toEqual({ HOME: "/fixture", ...bus });
	expect(inheritedEnv).toEqual({ HOME: "/fixture" });
	expect(result.ok).toBe(false);
});

test(
	"an opted-in unsaved CLI parent observes a hosted child turn and closes the host on disposal",
	() => runFixture("complete"),
	90_000,
);

test(
	"an opted-in unsaved CLI parent rebinds hosted children to the narrowed cwd after a committed move",
	() => runFixture("rescope"),
	90_000,
);

test(
	"F11: disposing during a hosted turn fences its completion from the next CLI parent",
	() => runFixture("dispose-in-flight"),
	90_000,
);

async function runFixture(scenario: "complete" | "dispose-in-flight" | "rescope") {
	const root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), "gjc-subsession-live-"));
	const agentDir = path.join(root, "agent");
	const turn = () => ({
		prompt: `hosted seed ${crypto.randomUUID()}`,
		answer: `hosted answer ${crypto.randomUUID()}`,
		requests: 0,
		entered: Promise.withResolvers<AbortSignal>(),
		release: Promise.withResolvers<void>(),
	});
	const first = turn();
	const successor = turn();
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
			const messages = JSON.stringify(body.messages);
			const seed = [first, successor].find(candidate => messages.includes(candidate.prompt));
			if (body.model !== "fixture-model" || !seed) return new Response("Unexpected prompt", { status: 400 });
			seed.requests++;
			seed.entered.resolve(request.signal);
			await seed.release.promise;
			const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
				`data: ${JSON.stringify({
					id: "fixture-completion",
					object: "chat.completion.chunk",
					created: 1,
					model: "fixture-model",
					choices: [{ index: 0, delta, finish_reason: finishReason }],
				})}\n\n`;
			return new Response(
				`${chunk({ role: "assistant", content: seed.answer }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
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
			"PI_CODING_AGENT_DIR",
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
		process.env.PI_CODING_AGENT_DIR = agentDir;
		// The CLI model registry uses the process-wide directory resolver, not scoped Settings.
		setAgentDir(agentDir);
		await fs.mkdir(agentDir, { mode: 0o700 });
		await fs.writeFile(
			path.join(agentDir, "config.yml"),
			"async:\n  enabled: true\nmarketplace:\n  autoUpdate: off\n",
		);
		// A models.yml apiKey is a runtime override, not transferable persisted auth.
		const origin = `http://127.0.0.1:${provider.port}`;
		await fs.writeFile(
			path.join(agentDir, "models.yml"),
			`providers:\n  fixture:\n    baseUrl: ${origin}/v1\n    credential: store\n    api: openai-completions\n    models:\n      - id: fixture-model\n        name: Fixture Model\n        contextWindow: 32768\n        maxTokens: 4096\n`,
		);
		const auth = await discoverAuthStorage(agentDir, await resolveStartupAuthConfig(agentDir));
		storage = auth;
		await auth.set("fixture", { type: "api_key", key: "fixture-key", origin });
		await fs.mkdir(path.join(root, "tmp"), { mode: 0o700 });
		const env = createFixtureBrokerEnvironment(root, agentDir);
		// Exercise a real headless child independently of the runner's tmux and
		// systemd installation. Managed launches have separate effect-marker tests.
		env.GJC_TMUX_COMMAND = path.join(root, "missing-tmux");
		fixture = await startFixtureBrokerWithLeaseForTest({ agentDir, env });
		const live = async (id: string) =>
			(await new SessionIndex(agentDir).open())
				.listSessionIdentities()
				.some(row => row.sessionId === id && row.live && row.endpointGeneration > 0);
		const stop = new Error("end interactive fixture");
		let retired: SubsessionReceipt | undefined;
		// Only replace the terminal paint/input loop. The CLI must establish the exact
		// interactive options, registration extension and persisted store pair itself.
		const runParent = async (seed: typeof first, parentAuth: AuthStorage) =>
			runRootCommand(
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
					discoverAuthStorage: async () => parentAuth,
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
								let service = sessionSubsessions(session);
								if (!service) throw new Error("Interactive parent did not bind the subsession service");
								expect(service.list().children).toEqual([]);
								const parentId = session.sessionManager.getSessionId();
								if (!(await live(parentId)))
									throw new Error("CLI parent registration is not live before spawn.");
								let expectedChildCwd = root;
								if (scenario === "rescope") {
									const narrow = path.join(root, "narrow");
									await fs.mkdir(narrow, { recursive: true });
									expectedChildCwd = await fs.realpath(narrow);
									const previous = service;
									await session.sessionManager.moveTo(narrow);
									const rebound = sessionSubsessions(session);
									if (!rebound) throw new Error("Interactive parent did not rebind the subsession service");
									expect(rebound).not.toBe(previous);
									expect(rebound.list().children).toEqual([]);
									expect(() => previous.spawn({ requestKey: "retired", prompt: "retired" })).toThrow(
										"closing",
									);
									service = rebound;
								}
								const child = await service.spawn({ requestKey: "live-seed", prompt: seed.prompt });
								expect(child.cwd).toBe(expectedChildCwd);
								const childId = child.sessionId;
								expect(childId).not.toBe(session.sessionManager.getSessionId());
								expect(await live(childId)).toBe(true);
								expect(service.list().children).toEqual([child]);
								if (scenario === "dispose-in-flight" && seed === first) {
									const signal = await first.entered.promise;
									expect(signal.aborted).toBe(false);
									await session.dispose();
									expect(sessionSubsessions(session)).toBeUndefined();
									const state = service.list().children[0]?.hostState;
									if (state === "closed") {
										// A closed roster alone is not proof the provider was disconnected.
										if (!signal.aborted) {
											await once(signal, "abort", { signal: AbortSignal.timeout(10_000) });
										}
										expect(signal.aborted).toBe(true);
										expect(await live(childId)).toBe(false);
									} else {
										expect(state).toBe("uncertain");
									}
									retired = child;
									throw stop;
								}
								if (seed === successor) {
									if (!retired) throw new Error("No disposed child receipt");
									await successor.entered.promise;
									expect(childId).not.toBe(retired.sessionId);
									for (const handle of [retired.handle, child.handle]) {
										await expect(service.result(handle, retired.initialTurn)).rejects.toMatchObject({
											code: "not_owned",
										});
									}
								}
								const terminal = service.wait(child.handle, child.initialTurn, 30_000);
								// Let the old response go only once the successor is waiting on its own turn.
								first.release.resolve();
								if (seed === successor) {
									const pending = await service.result(child.handle, child.initialTurn);
									expect(["accepted", "in_flight"]).toContain(pending.status);
									successor.release.resolve();
								}
								expect(await terminal).toMatchObject({
									status: "terminal",
									result: { ...child.initialTurn, status: "terminal_ok", content: { text: seed.answer } },
								});
								expect(seed.requests).toBe(1);
								const { entries } = await service.read(child.handle);
								expect(entries.some(entry => entry.text.includes(seed.answer))).toBe(true);
								if (seed === successor)
									expect(entries.some(entry => entry.text.includes(first.answer))).toBe(false);
								await session.dispose();
								expect(sessionSubsessions(session)).toBeUndefined();
								expect(service.list().children[0]?.hostState).toBe("closed");
								expect(await live(childId)).toBe(false);
								throw stop;
							},
						}) as unknown as InteractiveMode,
				},
			);
		for (const seed of scenario === "dispose-in-flight" ? [first, successor] : [first]) {
			if (seed === successor) {
				storage.close();
				storage = await discoverAuthStorage(agentDir, await resolveStartupAuthConfig(agentDir));
			}
			try {
				await runParent(seed, storage);
				throw new Error("Interactive fixture exited before verifying disposal");
			} catch (error) {
				if (error !== stop) throw error;
			}
		}
		expect(first.requests).toBe(1);
	} finally {
		first.release.resolve();
		successor.release.resolve();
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
}
