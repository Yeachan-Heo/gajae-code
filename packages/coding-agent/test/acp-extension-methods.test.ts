import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";
import { createAcpConnection } from "../src/modes/acp/acp-mode";

const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

// The SDK only dispatches methods registered by name, so a gjc extension that is not
// registered fails as an unknown method instead of at compile time.
describe("ACP extension methods over a connection", () => {
	it("routes gjc's extension methods and rejects unknown ones", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-extension-"));
		roots.push(agentDir);
		const toAgent = new TransformStream<AnyMessage, AnyMessage>();
		const toClient = new TransformStream<AnyMessage, AnyMessage>();
		const connection = createAcpConnection({ readable: toAgent.readable, writable: toClient.writable }, { agentDir });
		const writer = toAgent.writable.getWriter();
		const reader = toClient.readable.getReader();
		const request = async (id: number, method: string, params: object): Promise<AnyMessage | undefined> => {
			await writer.write({ jsonrpc: "2.0", id, method, params });
			return (await reader.read()).value;
		};

		expect(await request(1, "initialize", { protocolVersion: 1 })).toMatchObject({ id: 1, result: {} });

		// Standard ACP request: validation failures reach the client as JSON-RPC errors.
		expect(await request(2, "session/set_model", {})).toEqual({
			jsonrpc: "2.0",
			id: 2,
			error: {
				code: -32602,
				message: "Invalid params: sessionId is required.",
				data: { code: "invalid_input", details: "sessionId is required." },
			},
		});

		// Custom `_gjc/sdk/*` extensions keep the result-envelope failure contract.
		const missingSession = { ok: false, error: { code: "invalid_input", message: "sessionId is required." } };
		for (const method of ["_gjc/sdk/control", "_gjc/sdk/query"])
			expect(await request(3, method, {})).toEqual({ jsonrpc: "2.0", id: 3, result: missingSession });

		expect(await request(4, "_gjc/unknown", {})).toMatchObject({
			id: 4,
			error: { code: -32601, data: { method: "_gjc/unknown" } },
		});

		// An unknown notification has no reply and must not end the connection.
		await writer.write({ jsonrpc: "2.0", method: "_vendor/unknown", params: {} });
		expect(await request(5, "authenticate", { methodId: "agent" })).toEqual({ jsonrpc: "2.0", id: 5, result: {} });

		connection.close();
		await connection.closed;
	});
});
