import {
	type AgentConnection,
	type AuthenticateRequest,
	type AuthenticateResponse,
	agent,
	type CancelNotification,
	type CloseSessionRequest,
	type CloseSessionResponse,
	type CreateTerminalRequest,
	type DeleteSessionRequest,
	type DeleteSessionResponse,
	type ForkSessionRequest,
	type ForkSessionResponse,
	type InitializeRequest,
	type InitializeResponse,
	type KillTerminalResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	type LoadSessionRequest,
	type LoadSessionResponse,
	methods,
	type NewSessionRequest,
	type NewSessionResponse,
	type PromptRequest,
	type PromptResponse,
	type ReadTextFileRequest,
	type ReadTextFileResponse,
	type ReleaseTerminalResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type ResumeSessionRequest,
	type ResumeSessionResponse,
	type SendRequestOptions,
	type SessionNotification,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
	type SetSessionModeRequest,
	type SetSessionModeResponse,
	type Stream,
	type TerminalOutputResponse,
	type WaitForTerminalExitResponse,
	type WriteTextFileRequest,
	type WriteTextFileResponse,
} from "@agentclientprotocol/sdk";

type JsonObject = Record<string, unknown>;

/**
 * Requests gjc answers beyond the protocol methods. The SDK rejects any other
 * method with `-32601`, so a new extension method must be added here to be reachable.
 */
export const ACP_EXTENSION_METHODS: readonly string[] = [
	"session/set_model",
	"_gjc/sdk/global",
	"_gjc/sdk/control",
	"_gjc/sdk/query",
];

/** A command running in a terminal the client owns. */
export interface AcpClientTerminal {
	readonly id: string;
	currentOutput(): Promise<TerminalOutputResponse>;
	waitForExit(): Promise<WaitForTerminalExitResponse>;
	kill(): Promise<KillTerminalResponse>;
	release(): Promise<ReleaseTerminalResponse>;
}

/** The connected ACP client, as the agent calls it. */
export interface AcpClientPeer {
	/** Aborts when the connection closes. */
	readonly signal: AbortSignal;
	/** Resolves when the connection closes. */
	readonly closed: Promise<void>;
	request(method: string, params: JsonObject, options?: SendRequestOptions): Promise<unknown>;
	sessionUpdate(params: SessionNotification): Promise<void>;
	requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
	readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse>;
	writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse>;
	createTerminal(params: CreateTerminalRequest): Promise<AcpClientTerminal>;
}

/** The ACP requests and notifications gjc handles. */
export interface AcpAgentHandlers {
	initialize(params: InitializeRequest): Promise<InitializeResponse>;
	authenticate(params: AuthenticateRequest): Promise<AuthenticateResponse>;
	newSession(params: NewSessionRequest): Promise<NewSessionResponse>;
	loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse>;
	resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse>;
	unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse>;
	listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse>;
	closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse>;
	deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse>;
	setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse>;
	setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse>;
	prompt(params: PromptRequest): Promise<PromptResponse>;
	cancel(params: CancelNotification): Promise<void>;
	extMethod(method: string, params: JsonObject): Promise<JsonObject>;
}

function createClientPeer(connection: AgentConnection): AcpClientPeer {
	const { client } = connection;
	return {
		signal: connection.signal,
		closed: connection.closed,
		request: (method, params, options) => client.request(method, params, options),
		sessionUpdate: params => client.notify(methods.client.session.update, params),
		requestPermission: params => client.request(methods.client.session.requestPermission, params),
		readTextFile: params => client.request(methods.client.fs.readTextFile, params),
		writeTextFile: params => client.request(methods.client.fs.writeTextFile, params),
		async createTerminal(params) {
			const { terminalId } = await client.request(methods.client.terminal.create, params);
			const terminal = { sessionId: params.sessionId, terminalId };
			return {
				id: terminalId,
				currentOutput: () => client.request(methods.client.terminal.output, terminal),
				waitForExit: () => client.request(methods.client.terminal.waitForExit, terminal),
				kill: () => client.request(methods.client.terminal.kill, terminal),
				release: () => client.request(methods.client.terminal.release, terminal),
			};
		},
	};
}

/** Serves gjc's ACP agent to the client on the other end of `stream`. */
export function connectAcpAgent(
	stream: Stream,
	createHandlers: (client: AcpClientPeer) => AcpAgentHandlers,
): AgentConnection {
	const app = agent()
		// Through SDK 1.x a message reaches a handler later the further down it is registered.
		// A cancel must stay ahead of the session requests below it, or a request sent right
		// after the cancel runs first.
		.onRequest(methods.agent.initialize, ({ params }) => handlers.initialize(params))
		.onRequest(methods.agent.session.new, ({ params }) => handlers.newSession(params))
		.onRequest(methods.agent.authenticate, ({ params }) => handlers.authenticate(params))
		.onRequest(methods.agent.session.prompt, ({ params }) => handlers.prompt(params))
		.onNotification(methods.agent.session.cancel, ({ params }) => handlers.cancel(params))
		.onRequest(methods.agent.session.load, ({ params }) => handlers.loadSession(params))
		.onRequest(methods.agent.session.list, ({ params }) => handlers.listSessions(params))
		.onRequest(methods.agent.session.delete, ({ params }) => handlers.deleteSession(params))
		.onRequest(methods.agent.session.fork, ({ params }) => handlers.unstable_forkSession(params))
		.onRequest(methods.agent.session.resume, ({ params }) => handlers.resumeSession(params))
		.onRequest(methods.agent.session.close, ({ params }) => handlers.closeSession(params))
		.onRequest(methods.agent.session.setMode, ({ params }) => handlers.setSessionMode(params))
		.onRequest(methods.agent.session.setConfigOption, ({ params }) => handlers.setSessionConfigOption(params));
	for (const method of ACP_EXTENSION_METHODS)
		app.onRequest(
			method,
			// The handler validates its own params and reports failures as `{ ok: false }`.
			params => params as JsonObject,
			({ params }) => handlers.extMethod(method, params),
		);
	const connection = app.connect(stream);
	// Messages are dispatched from the stream in later tasks, so none can arrive before this.
	const handlers = createHandlers(createClientPeer(connection));
	return connection;
}
