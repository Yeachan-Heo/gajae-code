import {
	type CancelNotification,
	type CloseSessionRequest,
	type CloseSessionResponse,
	type CreateElicitationRequest,
	type CreateElicitationResponse,
	type CreateTerminalRequest,
	type CreateTerminalResponse,
	client,
	type DeleteSessionRequest,
	type DeleteSessionResponse,
	type InitializeRequest,
	type InitializeResponse,
	type ListSessionsRequest,
	type ListSessionsResponse,
	type LoadSessionRequest,
	type LoadSessionResponse,
	methods,
	type NewSessionRequest,
	type NewSessionResponse,
	type PromptRequest,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
	type Stream,
} from "@agentclientprotocol/sdk/unstable";

type JsonObject = Record<string, unknown>;

/** What a test client answers. A request without a handler is rejected with `-32601`. */
export interface AcpTestClient {
	requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
	sessionUpdate(params: SessionNotification): Promise<void>;
	createTerminal?(params: CreateTerminalRequest): Promise<CreateTerminalResponse>;
	createElicitation?(params: CreateElicitationRequest): Promise<CreateElicitationResponse>;
}

/** The connected ACP agent, as a test calls it. */
export interface AcpTestConnection {
	/** Aborts when the connection closes. */
	readonly signal: AbortSignal;
	/** Resolves when the connection closes. */
	readonly closed: Promise<void>;
	close(error?: unknown): void;
	initialize(params: InitializeRequest): Promise<InitializeResponse>;
	newSession(params: NewSessionRequest): Promise<NewSessionResponse>;
	loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse>;
	listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse>;
	closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse>;
	deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse>;
	prompt(params: PromptRequest): Promise<PromptResponse>;
	cancel(params: CancelNotification): Promise<void>;
	extMethod(method: string, params: JsonObject): Promise<JsonObject>;
}

/** Connects a test client to the ACP agent on the other end of `stream`. */
export function connectAcpClient(handlers: AcpTestClient, stream: Stream): AcpTestConnection {
	const app = client()
		.onRequest(methods.client.session.requestPermission, ({ params }) => handlers.requestPermission(params))
		.onNotification(methods.client.session.update, ({ params }) => handlers.sessionUpdate(params));
	if (handlers.createTerminal)
		app.onRequest(methods.client.terminal.create, ({ params }) => handlers.createTerminal!(params));
	if (handlers.createElicitation)
		app.onRequest(methods.client.elicitation.create, ({ params }) => handlers.createElicitation!(params));

	const connection = app.connect(stream);
	const { agent } = connection;
	return {
		signal: connection.signal,
		closed: connection.closed,
		close: error => connection.close(error),
		initialize: params => agent.request(methods.agent.initialize, params),
		newSession: params => agent.request(methods.agent.session.new, params),
		loadSession: params => agent.request(methods.agent.session.load, params),
		listSessions: params => agent.request(methods.agent.session.list, params),
		closeSession: params => agent.request(methods.agent.session.close, params),
		deleteSession: params => agent.request(methods.agent.session.delete, params),
		prompt: params => agent.request(methods.agent.session.prompt, params),
		cancel: params => agent.notify(methods.agent.session.cancel, params),
		extMethod: (method, params) => agent.request<JsonObject>(method, params),
	};
}
