import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import packageJson from "../package.json" with { type: "json" };
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { ExtensionAPI, ExtensionContext } from "../src/extensibility/extensions";
import { AcpAgent } from "../src/modes/acp/acp-agent";
import type { AcpClientPeer } from "../src/modes/acp/acp-connection";
import { brokerProcessIncarnation, writeBrokerDiscovery } from "../src/sdk/broker/discovery";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { SESSION_INDEX_EVENT_VERSION } from "../src/sdk/broker/state-version";
import { createSdkSurfaceFactory } from "../src/sdk/host/session-runtime";
import { AuthStorage } from "../src/session/auth-storage";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

// The fixture aborts the ACP connection and removes its directory in the same
// cleanup pass, but the agent tears its sessions down asynchronously and reopens
// the session index, recreating .gjc/agent/sdk/sessions; the tracked sweep
// removes it at the end of the file.
const trackedTemp = trackTempDirs();

/**
 * The ACP agent below is the production class and the model profile list comes from the
 * production host surface over a real model registry. Only the WebSocket peer is a stand-in.
 * Like the real host, the peer executes every `turn.prompt` it receives.
 */

const PRESET = "work-preset";
const SESSION_ID = "gate-session";

const cleanup: Array<() => Promise<void> | void> = [];
let previousRegistryFlag: string | undefined;

beforeEach(() => {
	previousRegistryFlag = Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
	Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = "true";
});

afterEach(async () => {
	for (const step of cleanup.splice(0).reverse()) await step();
	if (previousRegistryFlag === undefined) delete Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED;
	else Bun.env.GJC_MODEL_PRESET_REGISTRY_DISABLED = previousRegistryFlag;
});

async function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 15_000): Promise<T> {
	return await Promise.race([
		promise,
		Bun.sleep(timeoutMs).then(() => {
			throw new Error(`Timed out waiting for ${label}`);
		}),
	]);
}

function modelsYaml(options: {
	defaultProviderKey: string | undefined;
	extraRole?: string;
	withOtherProvider?: boolean;
}): string {
	return [
		"providers:",
		"  work-provider:",
		"    baseUrl: https://models.example.invalid/v1",
		"    api: openai-completions",
		options.defaultProviderKey === undefined
			? "    apiKeyEnv: GJC_ACP_GATE_TEST_UNSET_KEY"
			: `    apiKey: ${options.defaultProviderKey}`,
		"    models:",
		"      - id: work-model",
		"        name: work-model",
		"        reasoning: false",
		"        input: [text]",
		"        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}",
		"        contextWindow: 1000",
		"        maxTokens: 100",
		...(options.withOtherProvider
			? [
					"  other-provider:",
					"    baseUrl: https://other.example.invalid/v1",
					"    api: openai-completions",
					"    apiKeyEnv: GJC_ACP_GATE_TEST_UNSET_OTHER_KEY",
					"    models:",
					"      - id: other-model",
					"        name: other-model",
					"        reasoning: false",
					"        input: [text]",
					"        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}",
					"        contextWindow: 1000",
					"        maxTokens: 100",
				]
			: []),
		"profiles:",
		`  ${PRESET}:`,
		"    required_providers: [work-provider]",
		"    model_mapping:",
		"      default: work-provider/work-model",
		...(options.extraRole === undefined ? [] : [`      executor: ${options.extraRole}`]),
	].join("\n");
}

async function createFixture(yaml: string, options: { primaryControlSurface?: "cli" | "sdk" } = {}) {
	const directory = await trackedTemp.mkdtemp(path.join(os.tmpdir(), "gjc-acp-preset-gate-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const agentDir = path.join(directory, ".gjc", "agent");
	const cwd = path.join(directory, "workspace");
	const token = "preset-gate-token";

	const authStorage = await AuthStorage.create(path.join(directory, "auth.db"));
	cleanup.push(() => authStorage.close());
	const modelsPath = path.join(directory, "models.yml");
	fs.writeFileSync(modelsPath, yaml);
	const registry = new ModelRegistry(authStorage, modelsPath);
	const ctx = {
		cwd,
		workflowGate: undefined,
		sdkBindings: () => [],
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getSessionFile: () => path.join(directory, "session.json"),
			getSessionName: () => undefined,
			getBranch: () => [],
		},
		getGoalState: () => undefined,
		modelRegistry: registry,
		settings: Settings.isolated(),
	} as unknown as ExtensionContext;
	const surface = createSdkSurfaceFactory({ ctx, id: SESSION_ID, api: {} as ExtensionAPI });

	const promptInputs: Array<Record<string, unknown>> = [];
	let promptSocket: { send(message: string): void } | undefined;
	let profileQueries = 0;
	let profileGate: Promise<void> | undefined;
	let brokerCloseGate: Promise<void> | undefined;
	let profileGateOnce = false;
	let progressGate: Promise<void> | undefined;
	let progressQueries = 0;
	let brokerCloses = 0;
	let brokerSession: Record<string, unknown> = {};
	const reply = (socket: { send(message: string): void }, id: unknown, result: unknown) =>
		socket.send(JSON.stringify({ type: "query_response", id, ok: true, result }));

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, srv) {
			if (new URL(request.url).searchParams.get("token") !== token)
				return new Response("Unauthorized", { status: 401 });
			if (!srv.upgrade(request, { data: undefined })) return new Response("Upgrade failed", { status: 400 });
		},
		websocket: {
			open(socket) {
				socket.send(JSON.stringify({ type: "hello", connectionId: "preset-gate" }));
			},
			async message(socket, raw) {
				const frame = JSON.parse(String(raw)) as Record<string, unknown>;
				if (frame.type === "register_provider") {
					socket.send(
						JSON.stringify({ type: "register_provider_result", id: frame.id, ok: true, leaseId: "lease" }),
					);
					return;
				}
				if (frame.type === "broker_request") {
					if (frame.operation === "session.close") {
						brokerCloses++;
						await brokerCloseGate;
					}
					const input = (frame.input ?? {}) as Record<string, unknown>;
					const result =
						frame.operation === "session.list"
							? input.resolveSessionId === SESSION_ID
								? { savedSession: { id: SESSION_ID, path: path.join(cwd, `${SESSION_ID}.jsonl`) } }
								: { sessions: [brokerSession] }
							: frame.operation === "session.get_endpoint"
								? {
										sessionId: SESSION_ID,
										endpoint: { url: `ws://127.0.0.1:${server.port}`, token },
									}
								: {};
					socket.send(JSON.stringify({ type: "broker_response", id: frame.id, ok: true, result }));
					return;
				}
				if (frame.type === "event_replay") {
					socket.send(
						JSON.stringify({
							type: "event_replay_result",
							id: frame.id,
							ok: true,
							generation: 1,
							lastSeq: 0,
							events: [],
						}),
					);
					return;
				}
				if (frame.type === "query_request") {
					switch (frame.query) {
						case "runtime.capabilities":
							return reply(socket, frame.id, {
								promptTerminalOutcomeVersion: 1,
								primaryControlSurface: options.primaryControlSurface ?? "cli",
							});
						case "context.get":
							return reply(socket, frame.id, {
								usage: { tokens: 0, contextWindow: 200_000, percent: 0, source: "provider_anchor" },
							});
						case "config.list/get":
							return reply(socket, frame.id, {
								page: {
									items: [
										{
											mode: "default",
											model: `gajae-code/${PRESET}`,
											modelPreset: PRESET,
											thinking: "medium",
										},
									],
									complete: true,
								},
							});
						case "models.profiles.list": {
							profileQueries++;
							// The host computes its answer first and may deliver it late.
							const items = await surface.query.getModelProfiles!();
							const gate = profileGate;
							if (profileGateOnce) profileGate = undefined;
							await gate;
							return reply(socket, frame.id, { page: { items, complete: true } });
						}
						case "session.progress":
							progressQueries++;
							await progressGate;
							return reply(socket, frame.id, { page: { items: [], complete: true } });
						default:
							return reply(socket, frame.id, { page: { items: [], complete: true } });
					}
				}
				if (frame.type === "control_request") {
					if (frame.operation === "turn.prompt") {
						promptInputs.push((frame.input ?? {}) as Record<string, unknown>);
						promptSocket = socket;
						socket.send(
							JSON.stringify({
								type: "control_response",
								id: frame.id,
								ok: true,
								result: {
									commandId: `command-${promptInputs.length}`,
									turnId: `turn-${promptInputs.length}`,
									accepted: true,
								},
							}),
						);
						return;
					}
					socket.send(JSON.stringify({ type: "control_response", id: frame.id, ok: true, result: {} }));
				}
			},
		},
	});
	cleanup.push(() => server.stop(true));

	await mkdir(cwd, { recursive: true });
	const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${SESSION_ID}.json`);
	await mkdir(path.dirname(endpointPath), { recursive: true });
	await Bun.write(
		endpointPath,
		JSON.stringify({ sessionId: SESSION_ID, pid: process.pid, url: `ws://127.0.0.1:${server.port}`, token }),
	);
	const endpointMtimeMs = (await stat(endpointPath)).mtimeMs;
	const processIncarnation = brokerProcessIncarnation(process.pid);
	if (!processIncarnation) throw new Error("Test process incarnation is unavailable.");
	brokerSession = {
		sessionId: SESSION_ID,
		locator: { cwd, worktreeRoot: null, stateRoot: path.join(cwd, ".gjc", "state") },
		live: true,
		endpointGeneration: 1,
		pid: process.pid,
		processIncarnation,
		hostIncarnation: processIncarnation,
		endpointMtimeMs,
	};
	const index = await new SessionIndex(agentDir).open();
	await index.append({
		type: "host_registered",
		sessionId: SESSION_ID,
		locator: { cwd, worktreeRoot: null, stateRoot: path.join(cwd, ".gjc", "state") },
		endpointGeneration: 1,
		pid: process.pid,
		processIncarnation,
		hostIncarnation: processIncarnation,
		endpointMtimeMs,
	});
	await index.checkpointLiveHeartbeats();
	await writeBrokerDiscovery(agentDir, {
		version: 1,
		protocolVersion: 3,
		packageGeneration: packageJson.version,
		sessionIndexVersion: SESSION_INDEX_EVENT_VERSION,
		filtersSessionEnv: 1,
		filtersEmbeddedLaunchEnv: 1,
		exitReceipts: 1,
		acpParentEnrollment: 1,
		subsessions: 1,
		ownerId: "test-owner",
		pid: process.pid,
		incarnation: processIncarnation,
		host: "127.0.0.1",
		port: server.port!,
		url: `ws://127.0.0.1:${server.port}`,
		token,
		startedAt: Date.now(),
		heartbeatAt: Date.now(),
	});

	const abort = new AbortController();
	cleanup.push(() => abort.abort());
	const updates: SessionNotification[] = [];
	const agent = new AcpAgent(
		{
			sessionUpdate: async (update: SessionNotification) => {
				updates.push(update);
			},
			signal: abort.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AcpClientPeer,
		{ agentDir },
	);
	await bounded(agent.initialize({ protocolVersion: 1, clientCapabilities: {} }), "initialize");

	const load = async () => {
		await bounded(agent.loadSession({ sessionId: SESSION_ID, cwd, mcpServers: [] }), "load session");
	};
	/** Sends one prompt on the loaded session and lets the host finish the turn it was given. */
	const sendPrompt = async () => {
		const before = promptInputs.length;
		const prompt = agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "go" }] });
		// Observe the rejection or the dispatch, whichever comes first, without leaving the loser dangling.
		const outcome = await bounded(
			Promise.race([
				prompt.then(
					value => ({ kind: "settled" as const, value }),
					error => ({ kind: "rejected" as const, error }),
				),
				(async () => {
					while (promptInputs.length === before) await Bun.sleep(5);
					return { kind: "dispatched" as const };
				})(),
			]),
			"prompt outcome",
		);
		if (outcome.kind === "dispatched") {
			promptSocket!.send(
				JSON.stringify({
					type: "agent_end",
					sessionId: SESSION_ID,
					commandId: `command-${promptInputs.length}`,
					turnId: `turn-${promptInputs.length}`,
					outcome: { kind: "stopped", reason: "end_turn", provenance: "agent" },
				}),
			);
			return { kind: "settled" as const, value: await bounded(prompt, "prompt completion") };
		}
		return outcome;
	};
	/** Holds every `models.profiles.list` answer until the returned release function is called. */
	const holdProfileAnswers = (options: { once?: boolean } = {}) => {
		const gate = Promise.withResolvers<void>();
		profileGate = gate.promise;
		profileGateOnce = options.once === true;
		return () => {
			profileGate = undefined;
			gate.resolve();
		};
	};
	/** Holds every `session.progress` answer until the returned release function is called. */
	const holdProgressAnswers = () => {
		const gate = Promise.withResolvers<void>();
		progressGate = gate.promise;
		return () => {
			progressGate = undefined;
			gate.resolve();
		};
	};
	/** Holds every brokered `session.close` answer until the returned release function is called. */
	const holdBrokerClose = () => {
		const gate = Promise.withResolvers<void>();
		brokerCloseGate = gate.promise;
		return () => {
			brokerCloseGate = undefined;
			gate.resolve();
		};
	};
	/** Lets the host finish the turn it was last given. */
	const finishTurn = () => {
		promptSocket!.send(
			JSON.stringify({
				type: "agent_end",
				sessionId: SESSION_ID,
				commandId: `command-${promptInputs.length}`,
				turnId: `turn-${promptInputs.length}`,
				outcome: { kind: "stopped", reason: "end_turn", provenance: "agent" },
			}),
		);
	};
	const loadAndPrompt = async () => {
		await load();
		return await sendPrompt();
	};

	return {
		registry,
		authStorage,
		promptInputs,
		load,
		sendPrompt,
		loadAndPrompt,
		agent,
		holdProfileAnswers,
		holdBrokerClose,
		holdProgressAnswers,
		progressQueries: () => progressQueries,
		brokerCloses: () => brokerCloses,
		finishTurn,
		profileQueries: () => profileQueries,
		updates,
		surface,
	};
}

describe("ACP prompt gate agrees with the host that runs the turn", () => {
	test("a prompt for a preset with no usable credentials is still refused as an authentication failure", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: undefined }));
		const outcome = await fixture.loadAndPrompt();
		expect(outcome.kind).toBe("rejected");
		expect((outcome as { error: { code?: string; message: string } }).error).toMatchObject({
			code: "authentication_failed",
			message: expect.stringContaining(`Model preset "${PRESET}" has no usable provider credentials.`),
		});
		expect(fixture.promptInputs).toHaveLength(0);
	});

	test("a preset whose default model is usable is not refused because a role points at a provider without credentials", async () => {
		const fixture = await createFixture(
			modelsYaml({ defaultProviderKey: "LITERAL", extraRole: "anthropic/claude-sonnet-4-5" }),
		);
		const outcome = await fixture.loadAndPrompt();
		expect(outcome).toMatchObject({ kind: "settled", value: { stopReason: "end_turn" } });
		expect(fixture.promptInputs).toHaveLength(1);
		const profiles = (await fixture.surface.query.getModelProfiles!()) as Array<{ id: string; available?: boolean }>;
		expect(profiles.find(profile => profile.id === PRESET)?.available).toBe(true);
	});

	test("a role that names a model missing from the catalog still makes the preset unavailable", async () => {
		const fixture = await createFixture(
			modelsYaml({ defaultProviderKey: "LITERAL", extraRole: "work-provider/no-such-model" }),
		);
		const outcome = await fixture.loadAndPrompt();
		expect(outcome.kind).toBe("rejected");
		expect(fixture.promptInputs).toHaveLength(0);
	});

	test("an unreadable credential state is not reported as missing credentials", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: "LITERAL" }));
		const original = fixture.registry.getApiKeyForProvider.bind(fixture.registry);
		fixture.registry.getApiKeyForProvider = (async () => {
			throw new Error("credential store busy");
		}) as typeof original;
		const outcome = await fixture.loadAndPrompt();
		expect(outcome).toMatchObject({ kind: "settled", value: { stopReason: "end_turn" } });
		expect(fixture.promptInputs).toHaveLength(1);
		const profiles = (await fixture.surface.query.getModelProfiles!()) as Array<{ id: string; available?: boolean }>;
		const item = profiles.find(profile => profile.id === PRESET);
		expect(item).toBeDefined();
		expect(item).not.toHaveProperty("available");
	});

	for (const failingCall of ["first", "later"] as const) {
		test(`a credential lookup that fails on its ${failingCall} call is unknown, not missing credentials`, async () => {
			const fixture = await createFixture(modelsYaml({ defaultProviderKey: "LITERAL" }));
			const original = fixture.registry.getApiKeyForProvider.bind(fixture.registry);
			let calls = 0;
			fixture.registry.getApiKeyForProvider = (async (...args: Parameters<typeof original>) => {
				if (args[0] === "work-provider") {
					calls++;
					if ((failingCall === "first") === (calls === 1)) throw new Error("credential store busy");
				}
				return await original(...args);
			}) as typeof original;
			// The prompt gate asks the host again before refusing, so judge the first answer directly.
			const profiles = (await fixture.surface.query.getModelProfiles!()) as Array<{ id: string }>;
			expect(profiles.find(profile => profile.id === PRESET)).not.toHaveProperty("available");
			calls = 0;
			const outcome = await fixture.loadAndPrompt();
			expect(outcome).toMatchObject({ kind: "settled", value: { stopReason: "end_turn" } });
			expect(fixture.promptInputs).toHaveLength(1);
		});
	}

	test("an open selector circuit does not make the preset unavailable", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: "LITERAL" }));
		fixture.registry.openSelectorCircuit("work-provider/work-model", 600_000, 600_000);
		const outcome = await fixture.loadAndPrompt();
		expect(outcome).toMatchObject({ kind: "settled", value: { stopReason: "end_turn" } });
		expect(fixture.promptInputs).toHaveLength(1);
	});

	test("credentials that appear after the session was loaded lift the recorded refusal", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: undefined }));
		await fixture.load();
		const first = await fixture.sendPrompt();
		expect(first.kind).toBe("rejected");
		expect(fixture.promptInputs).toHaveLength(0);
		const queriesAfterRefusal = fixture.profileQueries();
		fixture.authStorage.setRuntimeApiKey("work-provider", "runtime-key");
		// Same loaded session, new prompt: the gate must ask the host again instead of replaying the old answer.
		const outcome = await fixture.sendPrompt();
		expect(outcome).toMatchObject({ kind: "settled", value: { stopReason: "end_turn" } });
		expect(fixture.profileQueries()).toBeGreaterThan(queriesAfterRefusal);
		expect(fixture.promptInputs).toHaveLength(1);
	});

	test("two prompts revalidating the same session at once each get an answer and only one runs", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: undefined }));
		await fixture.load();
		fixture.authStorage.setRuntimeApiKey("work-provider", "runtime-key");
		const queriesBefore = fixture.profileQueries();
		const release = fixture.holdProfileAnswers();
		const settle = (prompt: Promise<unknown>) =>
			prompt.then(
				value => ({ kind: "settled" as const, value }),
				error => ({ kind: "rejected" as const, error }),
			);
		const first = settle(fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "one" }] }));
		const second = settle(fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "two" }] }));
		// The first request is inside the revalidation when the host answers; the second meets its reservation.
		while (fixture.profileQueries() < queriesBefore + 1) await Bun.sleep(5);
		await Bun.sleep(50);
		release();
		const answered = await bounded(
			Promise.race([
				Promise.all([first, second]),
				(async () => {
					while (fixture.promptInputs.length === 0) await Bun.sleep(5);
					await Bun.sleep(100);
					fixture.finishTurn();
					return await Promise.all([first, second]);
				})(),
			]),
			"both prompt answers",
			5_000,
		);
		expect(answered.filter(outcome => outcome.kind === "settled")).toHaveLength(1);
		const rejected = answered.filter(outcome => outcome.kind === "rejected") as Array<{
			error: { code?: string };
		}>;
		expect(rejected).toHaveLength(1);
		expect(rejected[0]!.error.code).toBe("conflict");
		expect(fixture.promptInputs).toHaveLength(1);
	});

	test("an unreadable credential state behind a bare role is unknown, not missing credentials", async () => {
		const fixture = await createFixture(
			modelsYaml({ defaultProviderKey: "LITERAL", extraRole: "other-model", withOtherProvider: true }),
		);
		const original = fixture.registry.getApiKeyForProvider.bind(fixture.registry);
		fixture.registry.getApiKeyForProvider = (async (...args: Parameters<typeof original>) => {
			if (args[0] === "other-provider") throw new Error("credential store busy");
			return await original(...args);
		}) as typeof original;
		// The prompt gate asks the host again before refusing, so judge the first answer directly.
		const profiles = (await fixture.surface.query.getModelProfiles!()) as Array<{ id: string }>;
		expect(profiles.find(profile => profile.id === PRESET)).not.toHaveProperty("available");
		const outcome = await fixture.loadAndPrompt();
		expect(outcome).toMatchObject({ kind: "settled", value: { stopReason: "end_turn" } });
		expect(fixture.promptInputs).toHaveLength(1);
	});

	test("a session closed while its prompt revalidates credentials is not prompted", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: undefined }));
		await fixture.load();
		fixture.authStorage.setRuntimeApiKey("work-provider", "runtime-key");
		const queriesBefore = fixture.profileQueries();
		const release = fixture.holdProfileAnswers();
		const prompt = fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "late" }] }).then(
			value => ({ kind: "settled" as const, value }),
			error => ({ kind: "rejected" as const, error }),
		);
		while (fixture.profileQueries() < queriesBefore + 1) await Bun.sleep(5);
		await bounded(fixture.agent.closeSession({ sessionId: SESSION_ID }), "close session");
		release();
		const outcome = await bounded(prompt, "prompt answer");
		expect(outcome.kind).toBe("rejected");
		expect(fixture.promptInputs).toHaveLength(0);
	});

	test("an SDK-owned session whose close awaits the broker is not prompted after revalidation clears", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: undefined }), {
			primaryControlSurface: "sdk",
		});
		await fixture.load();
		fixture.authStorage.setRuntimeApiKey("work-provider", "runtime-key");
		const queriesBefore = fixture.profileQueries();
		const releaseProfiles = fixture.holdProfileAnswers();
		const prompt = fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "late" }] }).then(
			value => ({ kind: "settled" as const, value }),
			error => ({ kind: "rejected" as const, error }),
		);
		while (fixture.profileQueries() < queriesBefore + 1) await Bun.sleep(5);
		// The close drops the ACP record at once and then waits for the broker before closing the adapter.
		const releaseClose = fixture.holdBrokerClose();
		const closing = fixture.agent.closeSession({ sessionId: SESSION_ID });
		while (fixture.brokerCloses() < 1) await Bun.sleep(5);
		releaseProfiles();
		const outcome = await bounded(prompt, "prompt answer while the broker close is pending");
		// Refused exactly like a prompt for a closed session, not settled later by a watchdog.
		expect(outcome).toMatchObject({
			kind: "rejected",
			error: { code: "not_found", message: expect.stringContaining("Unknown session") },
		});
		releaseClose();
		await bounded(closing, "close session");
		await Bun.sleep(100);
		expect(fixture.promptInputs).toHaveLength(0);
	});

	const settleOutcome = (prompt: Promise<unknown>) =>
		prompt.then(
			value => ({ kind: "settled" as const, value }),
			error => ({ kind: "rejected" as const, error }),
		);

	test("a prompt does not run beside a /progress command that is rechecking credentials", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: undefined }));
		await fixture.load();
		fixture.authStorage.setRuntimeApiKey("work-provider", "runtime-key");
		const queriesBefore = fixture.profileQueries();
		const release = fixture.holdProfileAnswers();
		const progress = settleOutcome(
			fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "/progress" }] }),
		);
		while (fixture.profileQueries() < queriesBefore + 1) await Bun.sleep(5);
		const other = settleOutcome(
			fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "two" }] }),
		);
		await Bun.sleep(50);
		release();
		expect(await bounded(other, "second prompt answer")).toMatchObject({
			kind: "rejected",
			error: { code: "conflict" },
		});
		await bounded(progress, "progress answer");
		expect(fixture.promptInputs).toHaveLength(0);
	});

	test("a /progress command keeps its reservation from the credential recheck through its query", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: undefined }));
		await fixture.load();
		fixture.authStorage.setRuntimeApiKey("work-provider", "runtime-key");
		const queriesBefore = fixture.profileQueries();
		const releaseProfiles = fixture.holdProfileAnswers();
		const releaseProgress = fixture.holdProgressAnswers();
		const progress = settleOutcome(
			fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "/progress" }] }),
		);
		const refusals: Array<{ kind: string; error?: { code?: string } }> = [];
		const probe = async () =>
			refusals.push(
				(await bounded(
					settleOutcome(
						fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "probe" }] }),
					),
					"probe answer",
				)) as { kind: string; error?: { code?: string } },
			);
		while (fixture.profileQueries() < queriesBefore + 1) await Bun.sleep(5);
		await probe();
		releaseProfiles();
		while (fixture.progressQueries() < 1) await Bun.sleep(5);
		await probe();
		releaseProgress();
		await bounded(progress, "progress answer");
		expect(refusals.map(outcome => outcome.error?.code)).toEqual(["conflict", "conflict"]);
		expect(fixture.promptInputs).toHaveLength(0);
	});

	test("a credential recheck that finishes after a profile switch does not restore the old failure", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: undefined }));
		await fixture.load();
		const release = fixture.holdProfileAnswers({ once: true });
		const queriesBefore = fixture.profileQueries();
		const prompt = settleOutcome(
			fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "late" }] }),
		);
		while (fixture.profileQueries() < queriesBefore + 1) await Bun.sleep(5);
		// The recheck holds an answer computed without credentials; the session state is then refreshed
		// for a profile that is usable.
		fixture.authStorage.setRuntimeApiKey("work-provider", "runtime-key");
		await bounded(
			fixture.agent.setSessionConfigOption({ sessionId: SESSION_ID, configId: "thinking", value: "medium" }),
			"session state refresh",
		);
		release();
		const outcome = await bounded(
			Promise.race([
				prompt,
				(async () => {
					while (fixture.promptInputs.length === 0) await Bun.sleep(5);
					await Bun.sleep(50);
					fixture.finishTurn();
					return await prompt;
				})(),
			]),
			"prompt answer",
		);
		expect(outcome).toMatchObject({ kind: "settled", value: { stopReason: "end_turn" } });
		expect(fixture.promptInputs).toHaveLength(1);
	});

	test("a prompt cancelled during its credential recheck ends as cancelled and is not dispatched", async () => {
		const fixture = await createFixture(modelsYaml({ defaultProviderKey: undefined }));
		await fixture.load();
		fixture.authStorage.setRuntimeApiKey("work-provider", "runtime-key");
		const queriesBefore = fixture.profileQueries();
		const release = fixture.holdProfileAnswers();
		const prompt = settleOutcome(
			fixture.agent.prompt({ sessionId: SESSION_ID, prompt: [{ type: "text", text: "late" }] }),
		);
		while (fixture.profileQueries() < queriesBefore + 1) await Bun.sleep(5);
		// The test host never acknowledges an abort; only the prompt's own answer is under test.
		await bounded(
			fixture.agent.cancel({ sessionId: SESSION_ID }).catch(() => undefined),
			"cancel",
		);
		release();
		expect(await bounded(prompt, "prompt answer")).toMatchObject({
			kind: "settled",
			value: { stopReason: "cancelled" },
		});
		expect(fixture.promptInputs).toHaveLength(0);
	});
});
