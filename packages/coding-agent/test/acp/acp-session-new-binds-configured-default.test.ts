import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";

import packageJson from "../../package.json" with { type: "json" };
import {
	AcpAgent,
	acpDefaultModelSelectionFromRoles,
	acpDefaultModelSelectorFromRoles,
} from "../../src/modes/acp/acp-agent";
import type { AcpClientPeer } from "../../src/modes/acp/acp-connection";
import type { AcpStartupOptions } from "../../src/modes/acp/startup-options";
import { writeBrokerDiscovery } from "../../src/sdk/broker/discovery";
import { SessionIndex } from "../../src/sdk/broker/session-index";
import { SESSION_INDEX_EVENT_VERSION } from "../../src/sdk/broker/state-version";
import { trackTempDirs } from "../helpers/tracked-temp-dirs";

// The fixture aborts the ACP connection and removes its directory at once, but the
// agent tears its sessions down asynchronously and reopens the session index,
// recreating agent/sdk/sessions; the tracked sweep removes it at the end of the file.
const trackedTemp = trackTempDirs();

setDefaultTimeout(20_000);

let fixtureCounter = 0;

interface BindingFixtureOptions {
	startupOptions?: AcpStartupOptions;
	effective?: { provider: string; modelId: string; thinkingLevel?: string | null } | null;
	configuredDefault?: string | string[];
	explicitModelSetChanged?: boolean;
	startupBindError?: string;
}

async function createBindingFixture(options: BindingFixtureOptions = {}) {
	const tempDir = trackedTemp.tempDirSync("@acp-bind-default-");
	const agentDir = path.join(tempDir.path(), "agent");
	const cwd = path.join(tempDir.path(), "workspace");
	const sessionId = `bind-default-session-${++fixtureCounter}`;
	const token = `bind-default-token-${fixtureCounter}`;
	const abort = new AbortController();
	let selectedModel: string | undefined;
	let selectedThinking: string | undefined;
	const controlOperations: Array<{ operation: string; input: unknown }> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (new URL(request.url).searchParams.get("token") !== token)
				return new Response("Unauthorized", { status: 401 });
			if (!server.upgrade(request, { data: undefined })) return new Response("Upgrade failed", { status: 400 });
		},
		websocket: {
			open(socket) {
				socket.send(JSON.stringify({ type: "hello", connectionId: "bind-default" }));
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
					if (frame.operation === "broker.status") {
						result = { capabilities: { ephemeralSessions: true } };
					} else if (frame.operation === "session.create") {
						const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);
						await fs.mkdir(path.dirname(endpointPath), { recursive: true });
						await Bun.write(
							endpointPath,
							JSON.stringify({ sessionId, pid: process.pid, url: `ws://127.0.0.1:${server.port}`, token }),
						);
						await fs.utimes(endpointPath, 0.001, 0.001);
						const index = await new SessionIndex(agentDir).open();
						await index.append({
							type: "host_registered",
							sessionId,
							locator: { cwd, worktreeRoot: null, stateRoot: path.join(cwd, ".gjc", "state") },
							endpointGeneration: 1,
							pid: process.pid,
							endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
						});
						result = {
							sessionId,
							endpointGeneration: 1,
							pid: process.pid,
							endpointMtimeMs: 1,
							endpoint: {
								sessionId,
								pid: process.pid,
								url: `ws://127.0.0.1:${server.port}`,
								token,
							},
						};
					}
					socket.send(JSON.stringify({ type: "broker_response", id: frame.id, ok: true, result }));
					return;
				}
				if (frame.type === "query_request") {
					let result: unknown;
					if (frame.query === "runtime.capabilities") {
						result = { promptTerminalOutcomeVersion: 1, primaryControlSurface: "sdk" };
					} else if (frame.query === "config.list/get") {
						result = {
							page: {
								items: [
									{ id: "mode", value: "default" },
									...(selectedModel ? [{ id: "model", value: selectedModel }] : []),
									...(selectedThinking ? [{ id: "thinking", value: selectedThinking }] : []),
								],
								complete: true,
							},
						};
					} else if (frame.query === "model.roles.get") {
						result = {
							roles: [],
							defaults: {
								roles: [
									{
										role: "default",
										target: "modelRoles",
										configured: options.configuredDefault ?? "omniroute/free-stack",
										effective: options.effective ?? null,
									},
								],
							},
						};
					} else if (frame.query === "models.list/current") {
						result = {
							page: {
								items: [
									{ provider: "omniroute", id: "free-stack", name: "free-stack" },
									{ provider: "omniroute", id: "resolved-model", name: "resolved-model" },
								],
								complete: true,
							},
						};
					} else if (frame.query === "providers.list/active") {
						result = {
							page: { items: [{ provider: "omniroute", connectionKind: "credential" }], complete: true },
						};
					} else {
						result = { page: { items: [], complete: true } };
					}
					socket.send(JSON.stringify({ type: "query_response", id: frame.id, ok: true, result }));
					return;
				}
				if (frame.type === "control_request") {
					const operation = String(frame.operation);
					const input = frame.input;
					controlOperations.push({ operation, input });
					let result: Record<string, unknown> = {};
					if (operation === "model.set") {
						if (options.explicitModelSetChanged === false) {
							result = { changed: false };
						} else {
							selectedModel = String((input as { id?: unknown } | undefined)?.id ?? "");
						}
					} else if (operation === "model.startup_bind") {
						if (options.startupBindError !== undefined) {
							socket.send(
								JSON.stringify({
									type: "control_response",
									id: frame.id,
									ok: false,
									error: { code: options.startupBindError, message: "startup bind failed" },
								}),
							);
							return;
						}
						const bind = input as { id?: unknown; thinkingLevel?: unknown } | undefined;
						selectedModel = String(bind?.id ?? "");
						if (typeof bind?.thinkingLevel === "string") selectedThinking = bind.thinkingLevel;
					} else if (operation === "thinking.set") {
						const level = (input as { level?: unknown } | undefined)?.level;
						if (typeof level === "string") selectedThinking = level;
					}
					socket.send(JSON.stringify({ type: "control_response", id: frame.id, ok: true, result }));
				}
			},
		},
	});
	const port = server.port;
	if (port === undefined) throw new Error("Expected fixture port");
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
		ownerId: "bind-default-owner",
		pid: process.pid,
		host: "127.0.0.1",
		port,
		url: `ws://127.0.0.1:${port}`,
		token,
		startedAt: Date.now(),
		heartbeatAt: Date.now(),
	});
	await fs.mkdir(cwd, { recursive: true });
	const agent = new AcpAgent(
		{
			sessionUpdate: async (_update: SessionNotification) => {},
			signal: abort.signal,
			closed: Promise.resolve(),
		} as AcpClientPeer,
		{ agentDir, ...(options.startupOptions ? { startupOptions: options.startupOptions } : {}) },
	);
	return {
		agent,
		cwd,
		controlOperations,
		dispose: () => {
			abort.abort();
			server.stop(true);
			tempDir.removeSync();
		},
	};
}

describe("ACP configured default model binding", () => {
	it("extracts the configured default selector and thinking level from model.roles.get", () => {
		expect(
			acpDefaultModelSelectorFromRoles({
				roles: [],
				defaults: {
					roles: [
						{
							role: "default",
							target: "modelRoles",
							configured: "omniroute/free-stack",
							effective: null,
						},
					],
				},
			}),
		).toBe("omniroute/free-stack");
		expect(
			acpDefaultModelSelectorFromRoles({
				defaults: {
					roles: [
						{
							role: "default",
							target: "modelRoles",
							configured: "omniroute/free-stack",
							effective: { provider: "omniroute", modelId: "resolved-model" },
						},
					],
				},
			}),
		).toBe("omniroute/resolved-model");
		expect(
			acpDefaultModelSelectorFromRoles({
				defaults: {
					roles: [
						{
							role: "default",
							target: "modelRoles",
							configured: "omniroute/free-stack:low",
							effective: { provider: "omniroute", modelId: "resolved-model", thinkingLevel: "high" },
						},
					],
				},
			}),
		).toBe("omniroute/resolved-model:high");
		expect(
			acpDefaultModelSelectionFromRoles({
				defaults: {
					roles: [
						{
							role: "default",
							target: "modelRoles",
							configured: "omniroute/free-stack:low",
							effective: null,
						},
					],
				},
			}),
		).toEqual({ id: "omniroute/free-stack", thinkingLevel: "low" });
		expect(acpDefaultModelSelectorFromRoles({ defaults: { roles: [] } })).toBeUndefined();
	});

	it("binds modelRoles.default through the startup-only path when session/new starts without a selected model", async () => {
		const fixture = await createBindingFixture();
		try {
			await fixture.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const response = await fixture.agent.newSession({ cwd: fixture.cwd, mcpServers: [] });
			expect(fixture.controlOperations).toContainEqual({
				operation: "model.startup_bind",
				input: expect.objectContaining({ id: "omniroute/free-stack", deadline: expect.any(Number) }),
			});
			expect(fixture.controlOperations.some(entry => entry.operation === "model.set")).toBe(false);
			const modelOption = response.configOptions?.find(option => option.id === "model");
			expect(modelOption?.currentValue).toBe("omniroute/free-stack");
			expect(
				modelOption && "options" in modelOption
					? modelOption.options.some(option => "value" in option && option.value === "omniroute/free-stack")
					: false,
			).toBe(true);
		} finally {
			fixture.dispose();
		}
	});

	it("carries the effective default-role thinking level through startup binding", async () => {
		const fixture = await createBindingFixture({
			effective: { provider: "omniroute", modelId: "resolved-model", thinkingLevel: "high" },
		});
		try {
			await fixture.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const response = await fixture.agent.newSession({ cwd: fixture.cwd, mcpServers: [] });
			expect(fixture.controlOperations).toContainEqual({
				operation: "model.startup_bind",
				input: expect.objectContaining({ id: "omniroute/resolved-model", thinkingLevel: "high" }),
			});
			const thinkingOption = response.configOptions?.find(option => option.id === "thinking");
			expect(thinkingOption?.currentValue).toBe("high");
		} finally {
			fixture.dispose();
		}
	});

	it("binds the enabledModels-filtered fallback instead of the disabled chain head", async () => {
		const fixture = await createBindingFixture({
			configuredDefault: ["omniroute/disabled-head", "omniroute/allowed-fallback"],
			effective: { provider: "omniroute", modelId: "allowed-fallback" },
		});
		try {
			await fixture.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const response = await fixture.agent.newSession({ cwd: fixture.cwd, mcpServers: [] });
			expect(fixture.controlOperations).toContainEqual({
				operation: "model.startup_bind",
				input: expect.objectContaining({ id: "omniroute/allowed-fallback" }),
			});
			expect(fixture.controlOperations.some(entry => entry.operation === "model.set")).toBe(false);
			const modelOption = response.configOptions?.find(option => option.id === "model");
			expect(modelOption?.currentValue).toBe("omniroute/allowed-fallback");
		} finally {
			fixture.dispose();
		}
	});

	it("fails session/new instead of exposing a session after an uncertain startup bind", async () => {
		const fixture = await createBindingFixture({ startupBindError: "uncertain_after_send" });
		try {
			await fixture.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			await expect(fixture.agent.newSession({ cwd: fixture.cwd, mcpServers: [] })).rejects.toMatchObject({
				code: "uncertain_after_send",
			});
		} finally {
			fixture.dispose();
		}
	});

	it("keeps an explicit startup thinking level over the default role's level during binding", async () => {
		const fixture = await createBindingFixture({
			effective: { provider: "omniroute", modelId: "resolved-model", thinkingLevel: "high" },
			startupOptions: { thinkingLevel: "low" },
		});
		try {
			await fixture.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const response = await fixture.agent.newSession({ cwd: fixture.cwd, mcpServers: [] });
			expect(fixture.controlOperations.map(entry => entry.operation)).toEqual([
				"permission_mode.set",
				"thinking.set",
				"model.startup_bind",
			]);
			expect(fixture.controlOperations).toContainEqual({
				operation: "model.startup_bind",
				input: expect.objectContaining({ id: "omniroute/resolved-model", thinkingLevel: "low" }),
			});
			const thinkingOption = response.configOptions?.find(option => option.id === "thinking");
			expect(thinkingOption?.currentValue).toBe("low");
		} finally {
			fixture.dispose();
		}
	});

	it("keeps an explicit startup thinking level when the default role has no level suffix", async () => {
		const fixture = await createBindingFixture({ startupOptions: { thinkingLevel: "low" } });
		try {
			await fixture.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const response = await fixture.agent.newSession({ cwd: fixture.cwd, mcpServers: [] });
			expect(fixture.controlOperations).toContainEqual({
				operation: "model.startup_bind",
				input: expect.objectContaining({ id: "omniroute/free-stack", thinkingLevel: "low" }),
			});
			const thinkingOption = response.configOptions?.find(option => option.id === "thinking");
			expect(thinkingOption?.currentValue).toBe("low");
		} finally {
			fixture.dispose();
		}
	});

	it("does not replace an explicit startup model with the configured default role", async () => {
		const fixture = await createBindingFixture({
			startupOptions: { modelId: "explicit/model" },
		});
		try {
			await fixture.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const response = await fixture.agent.newSession({ cwd: fixture.cwd, mcpServers: [] });
			expect(fixture.controlOperations).toContainEqual({
				operation: "model.set",
				input: { id: "explicit/model" },
			});
			expect(fixture.controlOperations.some(entry => entry.operation === "model.startup_bind")).toBe(false);
			const modelOption = response.configOptions?.find(option => option.id === "model");
			expect(modelOption?.currentValue).toBe("explicit/model");
		} finally {
			fixture.dispose();
		}
	});

	it("prohibits generic ACP control invocation of the startup-only model binder", async () => {
		const fixture = await createBindingFixture();
		try {
			await fixture.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const response = await fixture.agent.newSession({ cwd: fixture.cwd, mcpServers: [] });
			const before = fixture.controlOperations.length;
			const result = await fixture.agent.extMethod("_gjc/sdk/control", {
				sessionId: response.sessionId,
				operation: "model.startup_bind",
				input: { id: "omniroute/resolved-model" },
			});
			expect(result).toMatchObject({ ok: false, error: { code: "operation_prohibited" } });
			expect(fixture.controlOperations).toHaveLength(before);
		} finally {
			fixture.dispose();
		}
	});

	it("reports an explicit startup model no-op instead of substituting the configured default", async () => {
		const fixture = await createBindingFixture({
			startupOptions: { modelId: "explicit/model" },
			explicitModelSetChanged: false,
		});
		try {
			await fixture.agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			await expect(fixture.agent.newSession({ cwd: fixture.cwd, mcpServers: [] })).rejects.toThrow(
				/Startup model "explicit\/model" is unavailable/,
			);
			expect(fixture.controlOperations.some(entry => entry.operation === "model.startup_bind")).toBe(false);
		} finally {
			fixture.dispose();
		}
	});
});
