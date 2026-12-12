import { CLIENT_METHODS, type Client, RequestError } from "@agentclientprotocol/sdk";

/**
 * Explicit JSON-RPC `-32601` (Method not found) handlers for optional ACP client
 * requests that GJC's ACP providers do not advertise
 * (`clientCapabilities: { fs: {}, terminal: false }`).
 *
 * `@agentclientprotocol/sdk`'s `ClientSideConnection` registers all optional
 * `fs/*` and `terminal/*` handlers unconditionally with optional chaining, which
 * turns omitted methods on a `Client` implementation into empty `{}` / `null`
 * success responses instead of `-32601`.
 */
export const UNSUPPORTED_ACP_CLIENT_METHODS = {
	writeTextFile: () => {
		throw RequestError.methodNotFound(CLIENT_METHODS.fs_write_text_file);
	},
	readTextFile: () => {
		throw RequestError.methodNotFound(CLIENT_METHODS.fs_read_text_file);
	},
	createTerminal: () => {
		throw RequestError.methodNotFound(CLIENT_METHODS.terminal_create);
	},
	terminalOutput: () => {
		throw RequestError.methodNotFound(CLIENT_METHODS.terminal_output);
	},
	waitForTerminalExit: () => {
		throw RequestError.methodNotFound(CLIENT_METHODS.terminal_wait_for_exit);
	},
	killTerminal: () => {
		throw RequestError.methodNotFound(CLIENT_METHODS.terminal_kill);
	},
	releaseTerminal: () => {
		throw RequestError.methodNotFound(CLIENT_METHODS.terminal_release);
	},
} satisfies Partial<Client>;
