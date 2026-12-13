import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";
import { createAcpConnection } from "../src/modes/acp/acp-mode";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("rejects an ACP fork at a session cursor instead of forking the whole session", async () => {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-fork-cursor-"));
	cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }));
	const toAgent = new TransformStream<AnyMessage, AnyMessage>();
	const toClient = new TransformStream<AnyMessage, AnyMessage>();
	const connection = createAcpConnection({ readable: toAgent.readable, writable: toClient.writable }, { agentDir });
	cleanups.push(() => connection.close());
	const writer = toAgent.writable.getWriter();
	const reader = toClient.readable.getReader();
	await writer.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
	await reader.read();
	await writer.write({
		jsonrpc: "2.0",
		id: 2,
		method: "session/fork",
		params: { sessionId: "session-1", cwd: agentDir, mcpServers: [], cursorId: "cursor-1" },
	});
	expect((await reader.read()).value).toMatchObject({
		id: 2,
		error: { code: -32602, data: { code: "invalid_input" } },
	});
});
