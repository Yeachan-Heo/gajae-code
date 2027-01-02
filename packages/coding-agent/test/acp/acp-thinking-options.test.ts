import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RequestError, type SessionNotification } from "@agentclientprotocol/sdk/unstable";

import packageJson from "../../package.json" with { type: "json" };
import { AcpAgent, acpRequestFailure, acpSessionStateFromConfig } from "../../src/modes/acp/acp-agent";
import type { AcpClientPeer } from "../../src/modes/acp/acp-connection";
import { writeBrokerDiscovery } from "../../src/sdk/broker/discovery";
import { SessionIndex } from "../../src/sdk/broker/session-index";
import { SESSION_INDEX_EVENT_VERSION } from "../../src/sdk/broker/state-version";
import { trackTempDirs } from "../helpers/tracked-temp-dirs";

// The fixture aborts the ACP connection and removes its directory at once, but the
// agent tears its sessions down asynchronously and reopens the session index,
// recreating agent/sdk/sessions; the tracked sweep removes it at the end of the file.
const trackedTemp = trackTempDirs();

function config(model: string, thinking: string = "off"): unknown {
	return {
		result: {
			page: {
				items: [
					{ id: "model", value: model },
					{ id: "thinking", value: thinking },
				],
				complete: true,
			},
		},
	};
}

function catalog(model: string, validLevels: string[]): unknown {
	const [provider, id] = model.split("/", 2);
	return {
		result: {
			page: {
				items: [{ provider, id, name: id, thinking: { validLevels } }],
				complete: true,
			},
		},
	};
}

type ThinkingFixture = {
	agent: AcpAgent;
	sessionId: string;
	controlOperations: string[];
	controlRequests: Array<{ operation: string; input: unknown }>;
	queryOperations: string[];
	updates: SessionNotification[];
	dispose(): void;
};

async function createThinkingFixture(
	validLevels: string[],
	applyThinking: boolean,
	options?: {
		model?: string;
		modelPreset?: string;
		profiles?: Array<{ id: string; displayName?: string; available?: boolean }>;
		rejectModelSet?: { code: string; message: string };
		onThinkingSet?: (setModelState: (model: string, modelPreset?: string) => void) => void;
	},
): Promise<ThinkingFixture> {
	const tempDir = trackedTemp.tempDirSync("@acp-thinking-options-");
	const agentDir = path.join(tempDir.path(), "agent");
	const cwd = path.join(tempDir.path(), "workspace");
	const token = "acp-thinking-options-token";
	const sessionId = "thinking-options-session";
	const controlOperations: string[] = [];
	const controlRequests: Array<{ operation: string; input: unknown }> = [];
	const queryOperations: string[] = [];
	const profiles = options?.profiles ?? [
		{ id: "codex-medium", displayName: "Codex Medium", available: true },
		{ id: "claude-opus", displayName: "Claude Opus", available: true },
	];
	let currentThinking = "off";
	let currentModel = options?.model ?? "test/reasoning-model";
	let currentPreset = options?.modelPreset;
	let server!: ReturnType<typeof Bun.serve>;

	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (new URL(request.url).searchParams.get("token") !== token)
				return new Response("Unauthorized", { status: 401 });
			if (!server.upgrade(request, { data: undefined })) return new Response("Upgrade failed", { status: 400 });
		},
		websocket: {
			open(socket) {
				socket.send(JSON.stringify({ type: "hello", connectionId: "acp-thinking-options" }));
			},
			async message(socket, raw) {
				const frame = JSON.parse(String(raw)) as Record<string, unknown>;
				if (frame.type === "event_replay") {
					socket.send(JSON.stringify({ type: "event_replay_result", id: frame.id, events: [] }));
					return;
				}
				if (frame.type === "register_provider") {
					socket.send(
						JSON.stringify({ type: "register_provider_result", id: frame.id, ok: true, leaseId: "lease" }),
					);
					return;
				}
				if (frame.type === "broker_request") {
					let result: Record<string, unknown> = {};
					if (frame.operation === "session.create") {
						const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);
						await fs.mkdir(path.dirname(endpointPath), { recursive: true });
						await Bun.write(
							endpointPath,
							JSON.stringify({ sessionId, pid: process.pid, url: `ws://127.0.0.1:${server.port}`, token }),
						);
						await fs.utimes(endpointPath, 0.001, 0.001);
						const endpointMtimeMs = (await fs.stat(endpointPath)).mtimeMs;
						const index = await new SessionIndex(agentDir).open();
						await index.append({
							type: "host_registered",
							sessionId,
							locator: { cwd, worktreeRoot: null, stateRoot: path.join(cwd, ".gjc", "state") },
							endpointGeneration: 1,
							pid: process.pid,
							endpointMtimeMs,
						});
						result = {
							sessionId,
							endpointGeneration: 1,
							pid: process.pid,
							endpointMtimeMs,
							endpoint: { sessionId, pid: process.pid, url: `ws://127.0.0.1:${server.port}`, token },
						};
					}
					socket.send(JSON.stringify({ type: "broker_response", id: frame.id, ok: true, result }));
					return;
				}
				if (frame.type === "query_request") {
					const query = String(frame.query);
					queryOperations.push(query);
					const items =
						query === "config.list/get"
							? [
									{
										mode: "default",
										model: currentModel,
										thinking: currentThinking,
										...(currentPreset === undefined ? {} : { modelPreset: currentPreset }),
									},
								]
							: query === "models.list/current"
								? [
										{ provider: "test", id: "reasoning-model", name: "Reasoning", thinking: { validLevels } },
										{ provider: "test", id: "other-model", name: "Other", thinking: { validLevels } },
									]
								: query === "providers.list/active"
									? [{ provider: "test", connectionKind: "credential" }]
									: query === "models.profiles.list"
										? profiles
										: [];
					const result =
						query === "runtime.capabilities"
							? { promptTerminalOutcomeVersion: 1, primaryControlSurface: "sdk" }
							: query === "context.get"
								? { usage: { tokens: 0, contextWindow: 200_000, percent: 0, source: "test" } }
								: { page: { items, complete: true } };
					socket.send(JSON.stringify({ type: "query_response", id: frame.id, ok: true, result }));
					return;
				}
				if (frame.type !== "control_request") return;
				if (typeof frame.operation === "string") {
					controlOperations.push(frame.operation);
					controlRequests.push({ operation: frame.operation, input: frame.input });
				}
				if (frame.operation === "model.set" && options?.rejectModelSet) {
					socket.send(
						JSON.stringify({
							type: "control_response",
							id: frame.id,
							ok: false,
							error: options.rejectModelSet,
						}),
					);
					return;
				}
				if (frame.operation === "thinking.set" && applyThinking) {
					currentThinking = String((frame.input as { level?: unknown })?.level ?? "off");
					options?.onThinkingSet?.((model, modelPreset) => {
						currentModel = model;
						currentPreset = modelPreset;
					});
				}
				socket.send(JSON.stringify({ type: "control_response", id: frame.id, ok: true, result: {} }));
			},
		},
	});
	const port = server.port;
	if (port === undefined) throw new Error("Expected an ACP fixture server port");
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
		host: "127.0.0.1",
		port,
		url: `ws://127.0.0.1:${port}`,
		token,
		startedAt: Date.now(),
		heartbeatAt: Date.now(),
	});
	const abort = new AbortController();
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
	const created = await agent.newSession({ cwd, mcpServers: [] });
	return {
		agent,
		sessionId: created.sessionId,
		controlOperations,
		controlRequests,
		queryOperations,
		updates,
		dispose: () => {
			abort.abort();
			server.stop(true);
			tempDir.removeSync();
		},
	};
}

test("advertises only off for a non-reasoning model", () => {
	const state = acpSessionStateFromConfig(config("test/off-model"), catalog("test/off-model", ["off"]));
	const thinking = state.configOptions.find(option => option.id === "thinking");

	expect(thinking?.options).toEqual([{ value: "off", name: "off" }]);
});

test("advertises the model catalog thinking levels in order", () => {
	const levels = ["off", "minimal", "low", "medium", "high"];
	const state = acpSessionStateFromConfig(config("test/reasoning-model"), catalog("test/reasoning-model", levels));
	const thinking = state.configOptions.find(option => option.id === "thinking");

	expect(thinking?.options).toEqual(levels.map(value => ({ value, name: value })));
});

test("does not advertise an unsupported thinking level", () => {
	const state = acpSessionStateFromConfig(config("test/off-model"), catalog("test/off-model", ["off"]));
	const thinking = state.configOptions.find(option => option.id === "thinking");

	expect(thinking?.options.map(option => option.value)).not.toContain("high");
});

test("rejects an unsupported thinking level without sending thinking.set", async () => {
	const fixture = await createThinkingFixture(["off"], true);
	try {
		await expect(
			fixture.agent.setSessionConfigOption({
				sessionId: fixture.sessionId,
				configId: "thinking",
				value: "high",
			}),
		).rejects.toThrow(/Unsupported thinking level/);
		expect(fixture.controlOperations).not.toContain("thinking.set");
	} finally {
		fixture.dispose();
	}
});

test("rejects a thinking level that the host does not apply", async () => {
	const fixture = await createThinkingFixture(["off", "high"], false);
	try {
		await expect(
			fixture.agent.setSessionConfigOption({
				sessionId: fixture.sessionId,
				configId: "thinking",
				value: "high",
			}),
		).rejects.toThrow(/was not applied/);
		expect(fixture.controlOperations).toContain("thinking.set");
	} finally {
		fixture.dispose();
	}
});

test("resolves a supported thinking level when the host applies it", async () => {
	const fixture = await createThinkingFixture(["off", "high"], true);
	try {
		const result = await fixture.agent.setSessionConfigOption({
			sessionId: fixture.sessionId,
			configId: "thinking",
			value: "high",
		});
		expect(result.configOptions).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: "thinking", currentValue: "high" })]),
		);
	} finally {
		fixture.dispose();
	}
});

test("reads the model catalog once when setting a thinking level", async () => {
	const fixture = await createThinkingFixture(["off", "high"], true);
	try {
		fixture.queryOperations.length = 0;
		const result = await fixture.agent.setSessionConfigOption({
			sessionId: fixture.sessionId,
			configId: "thinking",
			value: "high",
		});
		expect(result.configOptions).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: "thinking", currentValue: "high" })]),
		);
		expect(fixture.queryOperations.filter(query => query === "models.list/current")).toHaveLength(1);
		expect(fixture.queryOperations.filter(query => query === "providers.list/active")).toHaveLength(1);
	} finally {
		fixture.dispose();
	}
});

test("refetches the concrete model catalog when thinking.set overlaps with a preset-to-model switch", async () => {
	const fixture = await createThinkingFixture(["off", "high"], true, {
		model: "gajae-code/codex-medium",
		modelPreset: "codex-medium",
		onThinkingSet: setModelState => setModelState("test/reasoning-model", undefined),
	});
	try {
		fixture.queryOperations.length = 0;
		fixture.updates.length = 0;
		const result = await fixture.agent.setSessionConfigOption({
			sessionId: fixture.sessionId,
			configId: "thinking",
			value: "high",
		});
		expect(fixture.queryOperations.filter(query => query === "models.profiles.list")).toHaveLength(1);
		expect(fixture.queryOperations.filter(query => query === "models.list/current")).toHaveLength(1);
		expect(fixture.queryOperations.filter(query => query === "providers.list/active")).toHaveLength(1);
		const modelOption = result.configOptions.find(option => option.id === "model");
		expect(modelOption?.type).toBe("select");
		if (modelOption?.type !== "select") throw new Error("Expected select model config option");
		expect(modelOption.currentValue).toBe("test/reasoning-model");
		expect(modelOption.options).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ value: "test/reasoning-model", name: "Reasoning" }),
				expect.objectContaining({ value: "test/other-model", name: "Other" }),
			]),
		);
	} finally {
		fixture.dispose();
	}
});

test("refetches the preset catalog when thinking.set overlaps with a model-to-preset switch", async () => {
	const fixture = await createThinkingFixture(["off", "high"], true, {
		model: "test/reasoning-model",
		onThinkingSet: setModelState => setModelState("gajae-code/codex-medium", "codex-medium"),
	});
	try {
		fixture.queryOperations.length = 0;
		fixture.updates.length = 0;
		const result = await fixture.agent.setSessionConfigOption({
			sessionId: fixture.sessionId,
			configId: "thinking",
			value: "high",
		});
		expect(fixture.queryOperations.filter(query => query === "models.list/current")).toHaveLength(1);
		expect(fixture.queryOperations.filter(query => query === "providers.list/active")).toHaveLength(1);
		expect(fixture.queryOperations.filter(query => query === "models.profiles.list")).toHaveLength(1);
		const modelOption = result.configOptions.find(option => option.id === "model");
		expect(modelOption?.type).toBe("select");
		if (modelOption?.type !== "select") throw new Error("Expected select model config option");
		expect(modelOption.currentValue).toBe("codex-medium");
		expect(modelOption.options).toEqual([
			{ value: "codex-medium", name: "Codex Medium" },
			{ value: "claude-opus", name: "Claude Opus" },
		]);
	} finally {
		fixture.dispose();
	}
});

test("routes concrete provider/id values to model.set while preserving bare and slash-bearing profile ids on model.profile.set", async () => {
	const fixture = await createThinkingFixture(["off"], true, {
		model: "gajae-code/codex-medium",
		modelPreset: "codex-medium",
		profiles: [
			{ id: "codex-medium", displayName: "Codex Medium", available: true },
			{ id: "claude-opus", displayName: "Claude Opus", available: true },
			{ id: "team/custom-profile", displayName: "Team Custom", available: true },
			{ id: "team/unavailable-profile", displayName: "Team Unavailable", available: false },
		],
	});
	try {
		fixture.controlRequests.length = 0;
		await fixture.agent.setSessionConfigOption({
			sessionId: fixture.sessionId,
			configId: "model",
			value: "__custom__",
		});
		await fixture.agent.setSessionConfigOption({
			sessionId: fixture.sessionId,
			configId: "model",
			value: "test/other-model",
		});
		await fixture.agent.setSessionConfigOption({
			sessionId: fixture.sessionId,
			configId: "model",
			value: "claude-opus",
		});
		await fixture.agent.setSessionConfigOption({
			sessionId: fixture.sessionId,
			configId: "model",
			value: "team/custom-profile",
		});
		await fixture.agent.setSessionConfigOption({
			sessionId: fixture.sessionId,
			configId: "model",
			value: "team/unavailable-profile",
		});
		expect(fixture.controlRequests).toEqual([
			{ operation: "model.set", input: { id: "test/other-model" } },
			{ operation: "model.profile.set", input: { id: "claude-opus" } },
			{ operation: "model.profile.set", input: { id: "team/custom-profile" } },
			{ operation: "model.profile.set", input: { id: "team/unavailable-profile" } },
		]);
	} finally {
		fixture.dispose();
	}
});

test("rejects invalid and failed session/set_model calls instead of resolving to { ok: false }", async () => {
	const fixture = await createThinkingFixture(["off"], true, {
		rejectModelSet: { code: "authentication_failed", message: "No credentials for provider" },
	});
	try {
		const captureError = async (work: Promise<unknown>): Promise<unknown> => {
			try {
				await work;
				return undefined;
			} catch (error) {
				return error;
			}
		};

		const omittedParams = await captureError(
			fixture.agent.extMethod("session/set_model", undefined as unknown as Record<string, unknown>),
		);
		expect(omittedParams).toMatchObject({ code: "invalid_input" });
		expect((acpRequestFailure(omittedParams) as RequestError).code).toBe(-32602);

		const nullParams = await captureError(
			fixture.agent.extMethod("session/set_model", null as unknown as Record<string, unknown>),
		);
		expect(nullParams).toMatchObject({ code: "invalid_input" });
		expect((acpRequestFailure(nullParams) as RequestError).code).toBe(-32602);

		const missingSession = await captureError(fixture.agent.extMethod("session/set_model", { modelId: "test/m" }));
		expect(missingSession).toMatchObject({ code: "invalid_input" });
		expect(acpRequestFailure(missingSession)).toBeInstanceOf(RequestError);

		const missingModel = await captureError(
			fixture.agent.extMethod("session/set_model", { sessionId: fixture.sessionId }),
		);
		expect(missingModel).toMatchObject({ code: "invalid_input" });

		const unknownSession = await captureError(
			fixture.agent.extMethod("session/set_model", { sessionId: "unknown-session", modelId: "test/m" }),
		);
		expect(unknownSession).toMatchObject({ code: "not_found" });

		const hostRejected = await captureError(
			fixture.agent.extMethod("session/set_model", {
				sessionId: fixture.sessionId,
				modelId: "test/other-model",
			}),
		);
		expect(hostRejected).toMatchObject({ code: "authentication_failed" });
		const mapped = acpRequestFailure(hostRejected);
		expect(mapped).toBeInstanceOf(RequestError);
		expect((mapped as RequestError).code).toBe(-32000);

		// Custom `_gjc/sdk/*` extensions preserve their `{ ok: false, error }` contract.
		expect(await fixture.agent.extMethod("_gjc/sdk/query", {})).toEqual({
			ok: false,
			error: { code: "invalid_input", message: "sessionId is required." },
		});
	} finally {
		fixture.dispose();
	}
});

test("throws typed AcpSdkAdapterError from setSessionConfigOption validation and apply failures", async () => {
	const fixture = await createThinkingFixture(["off", "high"], false);
	try {
		const captureError = async (work: Promise<unknown>): Promise<unknown> => {
			try {
				await work;
				return undefined;
			} catch (error) {
				return error;
			}
		};

		const booleanValue = await captureError(
			fixture.agent.setSessionConfigOption({
				sessionId: fixture.sessionId,
				configId: "thinking",
				type: "boolean",
				value: true,
			}),
		);
		expect(booleanValue).toMatchObject({ code: "invalid_input" });
		expect(acpRequestFailure(booleanValue)).toBeInstanceOf(RequestError);

		const unsupportedLevel = await captureError(
			fixture.agent.setSessionConfigOption({
				sessionId: fixture.sessionId,
				configId: "thinking",
				value: "xhigh",
			}),
		);
		expect(unsupportedLevel).toMatchObject({ code: "invalid_input" });
		expect((acpRequestFailure(unsupportedLevel) as RequestError).code).toBe(-32602);

		const notApplied = await captureError(
			fixture.agent.setSessionConfigOption({
				sessionId: fixture.sessionId,
				configId: "thinking",
				value: "high",
			}),
		);
		expect(notApplied).toMatchObject({ code: "unavailable" });
		expect(acpRequestFailure(notApplied)).toBeInstanceOf(RequestError);

		const unknownConfig = await captureError(
			fixture.agent.setSessionConfigOption({
				sessionId: fixture.sessionId,
				configId: "unknownOption",
				value: "x",
			}),
		);
		expect(unknownConfig).toMatchObject({ code: "invalid_input" });
		expect((acpRequestFailure(unknownConfig) as RequestError).code).toBe(-32602);
	} finally {
		fixture.dispose();
	}
});
