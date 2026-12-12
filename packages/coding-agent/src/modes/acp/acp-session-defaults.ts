import type { AnyMessage, Stream } from "@agentclientprotocol/sdk/unstable";

const SESSION_SETUP_METHODS: ReadonlySet<string> = new Set([
	"session/new",
	"session/load",
	"session/resume",
	"session/fork",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withServerDefaults(server: unknown): unknown {
	if (!isRecord(server)) return server;
	if (server.type === "http" || server.type === "sse") return { ...server, headers: server.headers ?? [] };
	if (typeof server.command === "string") return { ...server, args: server.args ?? [], env: server.env ?? [] };
	return server;
}

function withSessionDefaults(message: AnyMessage): AnyMessage {
	if (!("method" in message) || !SESSION_SETUP_METHODS.has(message.method) || !isRecord(message.params))
		return message;
	const params = { ...message.params };
	for (const list of ["mcpServers", "additionalDirectories"]) if (params[list] === null) params[list] = [];
	if (Array.isArray(params.mcpServers)) params.mcpServers = params.mcpServers.map(withServerDefaults);
	return { ...message, params };
}

/**
 * Fills in empty lists a client left out of its MCP servers (`args`, `env`, `headers`).
 * The protocol requires them, and the SDK refuses the whole session when one is
 * missing, so a client that omits an empty list could not open a session at all.
 */
export function withAcpSessionDefaults(stream: Stream): Stream {
	const fill = new TransformStream<AnyMessage, AnyMessage>({
		transform: (message, controller) => controller.enqueue(withSessionDefaults(message)),
	});
	return { writable: stream.writable, readable: stream.readable.pipeThrough(fill) };
}
