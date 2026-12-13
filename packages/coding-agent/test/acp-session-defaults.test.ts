import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AnyMessage, NewSessionRequest } from "@agentclientprotocol/sdk/unstable";
import { AcpAgent } from "../src/modes/acp/acp-agent";
import { createAcpConnection } from "../src/modes/acp/acp-mode";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Sends `session/new` over a connection and reports what gjc received and answered. */
async function newSession(params: object): Promise<{ received?: NewSessionRequest; response?: AnyMessage }> {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-defaults-"));
	cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }));
	let received: NewSessionRequest | undefined;
	const spy = spyOn(AcpAgent.prototype, "newSession").mockImplementation(async request => {
		received = request;
		return { sessionId: "session-1" };
	});
	cleanups.push(() => spy.mockRestore());
	const toAgent = new TransformStream<AnyMessage, AnyMessage>();
	const toClient = new TransformStream<AnyMessage, AnyMessage>();
	const connection = createAcpConnection({ readable: toAgent.readable, writable: toClient.writable }, { agentDir });
	cleanups.push(() => connection.closed);
	const writer = toAgent.writable.getWriter();
	cleanups.push(() => writer.close());
	const reader = toClient.readable.getReader();
	await writer.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
	await reader.read();
	await writer.write({ jsonrpc: "2.0", id: 2, method: "session/new", params });
	const response = (await reader.read()).value;
	return { received, response };
}

describe("ACP session requests with omitted MCP lists", () => {
	it("opens the session with every server and fills in the empty lists", async () => {
		const { received, response } = await newSession({
			cwd: "/workspace",
			mcpServers: [
				{ name: "local", command: "node" },
				{ type: "http", name: "remote", url: "https://example.test/mcp" },
				{ name: "full", command: "node", args: ["mcp.js"], env: [{ name: "KEY", value: "value" }] },
			],
		});
		expect(response).toEqual({ jsonrpc: "2.0", id: 2, result: { sessionId: "session-1" } });
		expect(received?.mcpServers).toEqual([
			{ name: "local", command: "node", args: [], env: [] },
			{ type: "http", name: "remote", url: "https://example.test/mcp", headers: [] },
			{ name: "full", command: "node", args: ["mcp.js"], env: [{ name: "KEY", value: "value" }] },
		]);
	});

	it("treats null lists as empty", async () => {
		const { received } = await newSession({ cwd: "/workspace", mcpServers: null, additionalDirectories: null });
		expect(received).toMatchObject({ mcpServers: [], additionalDirectories: [] });
	});

	it("still rejects a server entry it cannot use", async () => {
		const { received, response } = await newSession({ cwd: "/workspace", mcpServers: [{ name: "nothing" }] });
		expect(response).toMatchObject({ id: 2, error: { code: -32602 } });
		expect(received).toBeUndefined();
	});
});
