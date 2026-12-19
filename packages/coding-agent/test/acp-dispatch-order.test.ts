import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AcpAgent } from "../src/modes/acp/acp-agent";
import { createAcpConnection, createAcpTransport } from "../src/modes/acp/acp-mode";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("ACP dispatch order", () => {
	// Clients send a cancel and the next request back to back, so both can arrive in one read.
	it("handles a cancel and a request sent together in the order they were sent", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-order-"));
		cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }));
		const handled: string[] = [];
		const cancel = spyOn(AcpAgent.prototype, "cancel").mockImplementation(async () => {
			handled.push("session/cancel");
		});
		const close = spyOn(AcpAgent.prototype, "closeSession").mockImplementation(async () => {
			handled.push("session/close");
			return {};
		});
		const list = spyOn(AcpAgent.prototype, "listSessions").mockImplementation(async () => {
			handled.push("session/list");
			return { sessions: [] };
		});
		cleanups.push(
			() => cancel.mockRestore(),
			() => close.mockRestore(),
			() => list.mockRestore(),
		);

		const toAgent = new TransformStream<Uint8Array, Uint8Array>();
		const toClient = new TransformStream<Uint8Array, Uint8Array>();
		const connection = createAcpConnection(createAcpTransport(toClient.writable, toAgent.readable), { agentDir });
		cleanups.push(() => connection.close());
		const writer = toAgent.writable.getWriter();
		const reader = toClient.readable.getReader();
		const send = (...messages: object[]): Promise<void> =>
			writer.write(
				new TextEncoder().encode(
					messages.map(message => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""),
				),
			);

		await send({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
		await reader.read();
		const cancelMessage = { method: "session/cancel", params: { sessionId: "s" } };
		await send({ id: 2, method: "session/close", params: { sessionId: "s" } }, cancelMessage);
		await reader.read();
		await send(cancelMessage, { id: 3, method: "session/list", params: {} });
		await reader.read();

		expect(handled).toEqual(["session/close", "session/cancel", "session/cancel", "session/list"]);
	});
});
