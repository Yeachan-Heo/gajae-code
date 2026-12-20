import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { TempDir } from "@gajae-code/utils";
import packageJson from "../../package.json" with { type: "json" };
import { AcpAgent, acpDefaultModelSelectorFromRoles } from "../../src/modes/acp/acp-agent";
import type { AcpClientPeer } from "../../src/modes/acp/acp-connection";
import { writeBrokerDiscovery } from "../../src/sdk/broker/discovery";
import { SessionIndex } from "../../src/sdk/broker/session-index";

setDefaultTimeout(20_000);

describe("ACP configured default model binding", () => {
	it("extracts the configured default selector from model.roles.get", () => {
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
		expect(acpDefaultModelSelectorFromRoles({ defaults: { roles: [] } })).toBeUndefined();
	});

	it("binds modelRoles.default when session/new starts without a selected model", async () => {
		const tempDir = TempDir.createSync("@acp-bind-default-");
		const agentDir = path.join(tempDir.path(), "agent");
		const cwd = path.join(tempDir.path(), "workspace");
		const sessionId = "bind-default-session";
		const token = "bind-default-token";
		const abort = new AbortController();
		let selectedModel: string | undefined;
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
											configured: "omniroute/free-stack",
											effective: null,
										},
									],
								},
							};
						} else if (frame.query === "models.list/current") {
							result = {
								page: {
									items: [{ provider: "omniroute", id: "free-stack", name: "free-stack" }],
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
						controlOperations.push({ operation, input: frame.input });
						if (operation === "model.set") {
							selectedModel = String((frame.input as { id?: unknown } | undefined)?.id ?? "");
						}
						socket.send(JSON.stringify({ type: "control_response", id: frame.id, ok: true, result: {} }));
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
			filtersSessionEnv: 1,
			filtersEmbeddedLaunchEnv: 1,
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
			{ agentDir },
		);
		try {
			await agent.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const response = await agent.newSession({ cwd, mcpServers: [] });
			expect(controlOperations).toContainEqual({
				operation: "model.set",
				input: { id: "omniroute/free-stack" },
			});
			const modelOption = response.configOptions?.find(option => option.id === "model");
			expect(modelOption?.currentValue).toBe("omniroute/free-stack");
			expect(
				modelOption && "options" in modelOption
					? modelOption.options.some(option => "value" in option && option.value === "omniroute/free-stack")
					: false,
			).toBe(true);
		} finally {
			abort.abort();
			server.stop(true);
			tempDir.removeSync();
		}
	});
});
