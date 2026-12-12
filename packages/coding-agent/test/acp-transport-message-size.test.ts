import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ACP_MAX_MESSAGE_BYTES, createAcpConnection, createAcpTransport } from "../src/modes/acp/acp-mode";
import { MAX_IMAGE_INPUT_BYTES, MAX_STAGED_PROMPT_IMAGES } from "../src/utils/image-limits";

const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("ACP transport message size", () => {
	it("leaves room for every image a prompt may stage", () => {
		const encodedImages = MAX_STAGED_PROMPT_IMAGES * Math.ceil((MAX_IMAGE_INPUT_BYTES * 4) / 3);
		expect(ACP_MAX_MESSAGE_BYTES).toBeGreaterThan(encodedImages);
	});

	it("answers a message larger than the SDK's 32 MiB default and keeps the connection", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-acp-message-size-"));
		roots.push(agentDir);
		const toAgent = new TransformStream<Uint8Array, Uint8Array>();
		const toClient = new TransformStream<Uint8Array, Uint8Array>();
		const connection = createAcpConnection(createAcpTransport(toClient.writable, toAgent.readable), { agentDir });
		const writer = toAgent.writable.getWriter();
		const reader = toClient.readable.getReader();
		const decoder = new TextDecoder();
		let buffered = "";
		const request = async (id: number, method: string, params: object): Promise<unknown> => {
			const line = new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
			const written = (async () => {
				for (let offset = 0; offset < line.length; offset += 65_536)
					await writer.write(line.subarray(offset, offset + 65_536));
			})();
			while (!buffered.includes("\n")) {
				const { value, done } = await reader.read();
				if (done) throw new Error("ACP connection closed before answering.");
				buffered += decoder.decode(value, { stream: true });
			}
			await written;
			const end = buffered.indexOf("\n");
			const response: unknown = JSON.parse(buffered.slice(0, end));
			buffered = buffered.slice(end + 1);
			return response;
		};

		const initialized = await request(1, "initialize", { protocolVersion: 1 });
		expect(initialized).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
		const large = await request(2, "authenticate", {
			methodId: "agent",
			_meta: { padding: "A".repeat(33 * 1024 * 1024) },
		});
		expect(large).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
		expect(connection.signal.aborted).toBe(false);

		await writer.close();
		await connection.closed;
	}, 30_000);
});
