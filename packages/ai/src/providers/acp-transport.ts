import {
	type CancelNotification,
	type CloseSessionRequest,
	type CloseSessionResponse,
	client,
	type InitializeRequest,
	type InitializeResponse,
	methods,
	type NewSessionRequest,
	type NewSessionResponse,
	ndJsonStream,
	type PromptRequest,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
	type Stream,
} from "@agentclientprotocol/sdk";

/**
 * The ACP SDK ends the whole connection when one incoming message passes its
 * 32 MiB default. The agent CLI here is a child process gjc launched, and one
 * update can carry an entire tool result or image, so the cap only guards
 * against a runaway stream rather than limiting real output.
 */
export const ACP_CHILD_MAX_MESSAGE_BYTES = 512 * 1024 * 1024;

/** Newline-delimited JSON transport to an agent CLI's stdio. */
export function acpChildStream(output: WritableStream<Uint8Array>, input: ReadableStream<Uint8Array>): Stream {
	return ndJsonStream(output, input, { maxMessageBytes: ACP_CHILD_MAX_MESSAGE_BYTES });
}

/** What a provider does with the messages its agent CLI sends. */
export interface AcpClientHandlers {
	requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
	sessionUpdate(params: SessionNotification): void;
}

/**
 * The connected agent CLI, as a provider calls it. The SDK also accepts
 * calls that match no protocol method and leaves them unchecked, so the request
 * and response types are fixed here.
 */
export interface AcpAgentPeer {
	initialize(params: InitializeRequest): Promise<InitializeResponse>;
	newSession(params: NewSessionRequest): Promise<NewSessionResponse>;
	setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse>;
	prompt(params: PromptRequest): Promise<PromptResponse>;
	closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse>;
	cancel(params: CancelNotification): Promise<void>;
}

/** Sent as `null`. Typed `never` because no protocol response type allows it. */
const NO_RESULT = undefined as never;

/** Connects to an agent CLI as its ACP client. Pending requests reject once the child's stdout ends. */
export function connectAcpChild(stream: Stream, handlers: AcpClientHandlers): AcpAgentPeer {
	const { agent } = client()
		// `session/update` must stay ahead of the handlers below: each handler in
		// front of it delays an update, and one that arrives together with the prompt
		// response would then be applied after the turn has settled.
		.onRequest(methods.client.session.requestPermission, ({ params }) => handlers.requestPermission(params))
		.onNotification(methods.client.session.update, ({ params }) => handlers.sessionUpdate(params))
		// gjc advertises neither file nor terminal access. An agent that calls these
		// anyway has always received an empty result rather than "method not found".
		.onRequest(methods.client.fs.writeTextFile, () => {})
		.onRequest(methods.client.fs.readTextFile, () => NO_RESULT)
		.onRequest(methods.client.terminal.create, () => NO_RESULT)
		.onRequest(methods.client.terminal.output, () => NO_RESULT)
		.onRequest(methods.client.terminal.release, () => {})
		.onRequest(methods.client.terminal.waitForExit, () => NO_RESULT)
		.onRequest(methods.client.terminal.kill, () => {})
		.connect(stream);
	// Left without a type annotation on purpose: the SDK's untyped overload infers
	// its result from the expected type, which would hide a request that fell through
	// to it. Inferred first, such a request is `Promise<unknown>` and fails the return.
	const peer = {
		initialize: (params: InitializeRequest) => agent.request(methods.agent.initialize, params),
		newSession: (params: NewSessionRequest) => agent.request(methods.agent.session.new, params),
		setSessionConfigOption: (params: SetSessionConfigOptionRequest) =>
			agent.request(methods.agent.session.setConfigOption, params),
		prompt: (params: PromptRequest) => agent.request(methods.agent.session.prompt, params),
		closeSession: (params: CloseSessionRequest) => agent.request(methods.agent.session.close, params),
		cancel: (params: CancelNotification) => agent.notify(methods.agent.session.cancel, params),
	};
	return peer;
}
