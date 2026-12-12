import * as stream from "node:stream";
import { type AgentConnection, ndJsonStream, type Stream } from "@agentclientprotocol/sdk/unstable";
import { MAX_IMAGE_INPUT_BYTES, MAX_STAGED_PROMPT_IMAGES } from "../../utils/image-limits";
import { AcpAgent, acpRequestFailure } from "./acp-agent";
import { type AcpAgentHandlers, connectAcpAgent } from "./acp-connection";
import { withAcpSessionDefaults } from "./acp-session-defaults";
import type { AcpStartupOptions } from "./startup-options";

/**
 * Largest incoming message: every image a prompt may stage, each at the size limit
 * and base64-encoded, plus room for text and framing. The SDK ends the connection,
 * and with it every session, when a message passes the cap. Its 32 MiB default is
 * below two full-size images, so a prompt gjc accepts would drop the client.
 */
export const ACP_MAX_MESSAGE_BYTES =
	MAX_STAGED_PROMPT_IMAGES * Math.ceil(MAX_IMAGE_INPUT_BYTES / 3) * 4 + 64 * 1024 * 1024;

export interface AcpModeOptions {
	agentDir?: string;
	startupOptions?: AcpStartupOptions;
}

/**
 * Every agent method reports failures to the client, and the SDK only derives a
 * JSON-RPC code from a `RequestError` — anything else collapses to an opaque
 * `-32603 Internal error` with the reason buried in `data`. Translating once at the
 * connection boundary keeps that contract in one place instead of asking each method
 * to remember it.
 */
function withAcpRequestFailures(agent: AcpAgent): AcpAgentHandlers {
	const wrapped = new Map<string | symbol, (...args: unknown[]) => unknown>();
	return new Proxy(agent, {
		get(target, property) {
			// Read against the target, not the proxy: `signal`/`closed` are getters that
			// touch private fields, and the proxy carries no private-field brand.
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const cached = wrapped.get(property);
			if (cached) return cached;
			// Cache per property so repeated reads keep a stable method identity.
			const wrapper = (...args: unknown[]) => {
				try {
					const result = (value as (...a: unknown[]) => unknown).apply(target, args);
					return result instanceof Promise
						? result.catch((error: unknown) => {
								throw acpRequestFailure(error);
							})
						: result;
				} catch (error) {
					throw acpRequestFailure(error);
				}
			};
			wrapped.set(property, wrapper);
			return wrapper;
		},
	});
}

export function createAcpConnection(transport: Stream, options: AcpModeOptions = {}): AgentConnection {
	return connectAcpAgent(withAcpSessionDefaults(transport), client =>
		withAcpRequestFailures(new AcpAgent(client, options)),
	);
}

/** Newline-delimited JSON transport to the ACP client. */
export function createAcpTransport(output: WritableStream<Uint8Array>, input: ReadableStream<Uint8Array>): Stream {
	return ndJsonStream(output, input, { maxMessageBytes: ACP_MAX_MESSAGE_BYTES });
}

export async function runAcpMode(options: AcpModeOptions = {}): Promise<never> {
	const input = stream.Writable.toWeb(process.stdout);
	const output = stream.Readable.toWeb(process.stdin);
	const transport = createAcpTransport(input, output);
	const connection = createAcpConnection(transport, options);
	await connection.closed;
	process.exit(0);
}
