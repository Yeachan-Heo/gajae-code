/**
 * ACP agent that writes JSON-RPC frames by hand instead of through the SDK, so a
 * test sees exactly what a provider put on the wire and controls how frames are
 * batched. The scenario is the first argument; the provider's own argv follows it.
 */

interface Frame {
	id?: number | string;
	method?: string;
	params?: { sessionId?: string };
	result?: unknown;
	error?: { code: number };
}

const SESSION_ID = "raw-session";
/** Enough updates that the process is gone before the client has handled them all. */
const BURST_EXIT_UPDATES = 2000;
const scenario = process.argv[2];
const terminal = { sessionId: SESSION_ID, terminalId: "terminal-1" };

/** Client methods the providers do not implement, plus malformed and unknown calls. */
const CLIENT_CALLS: ReadonlyArray<[label: string, method: string, params: object]> = [
	["fs/write_text_file", "fs/write_text_file", { sessionId: SESSION_ID, path: "/tmp/a", content: "a" }],
	["fs/read_text_file", "fs/read_text_file", { sessionId: SESSION_ID, path: "/tmp/a" }],
	["terminal/create", "terminal/create", { sessionId: SESSION_ID, command: "true" }],
	["terminal/output", "terminal/output", terminal],
	["terminal/release", "terminal/release", terminal],
	["terminal/wait_for_exit", "terminal/wait_for_exit", terminal],
	["terminal/kill", "terminal/kill", terminal],
	["malformed fs/read_text_file", "fs/read_text_file", { sessionId: SESSION_ID }],
	["malformed terminal/kill", "terminal/kill", { sessionId: SESSION_ID }],
	["malformed session/request_permission", "session/request_permission", { sessionId: SESSION_ID }],
	["elicitation/create", "elicitation/create", { sessionId: SESSION_ID, mode: "form", message: "?" }],
	["_vendor/unknown", "_vendor/unknown", {}],
];

function write(...frames: object[]): void {
	process.stdout.write(frames.map(frame => `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`).join(""));
}

function textChunk(text: string): object {
	return {
		method: "session/update",
		params: {
			sessionId: SESSION_ID,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		},
	};
}

let promptId: number | string | undefined;
const answers: Record<string, unknown> = {};

function finishPrompt(...texts: string[]): void {
	write(...texts.map(textChunk), { id: promptId, result: { stopReason: "end_turn" } });
}

function handle(frame: Frame): void {
	if (frame.method === undefined) {
		const call = CLIENT_CALLS[Number(frame.id)];
		if (!call) return;
		answers[call[0]] = frame.error ? { error: frame.error.code } : { result: frame.result };
		if (Object.keys(answers).length === CLIENT_CALLS.length) finishPrompt(JSON.stringify(answers));
		return;
	}
	switch (frame.method) {
		case "initialize":
			write({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
			return;
		case "session/new":
			write({ id: frame.id, result: { sessionId: SESSION_ID } });
			return;
		case "session/prompt":
			promptId = frame.id;
			if (scenario === "client-calls")
				write(...CLIENT_CALLS.map(([, method, params], id) => ({ id, method, params })));
			else if (scenario === "burst-exit") {
				finishPrompt(...Array<string>(BURST_EXIT_UPDATES).fill("x"));
				process.exit(0);
			} else if (scenario === "killed") {
				process.stderr.write("boom detail\n");
				write(textChunk("partial"));
				process.kill(process.pid, "SIGKILL");
			}
			// One write, so the last update and the prompt response reach the client together.
			else finishPrompt("a", "b", "c", "d");
			return;
	}
}

for await (const line of console) if (line.trim().length > 0) handle(JSON.parse(line) as Frame);
