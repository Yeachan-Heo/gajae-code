import { isBrokerAttachOnly, SDK_BROKER_AUTOSTART_ENV } from "../packages/coding-agent/src/sdk/broker/ensure";

const DEFAULT_GRACEFUL_TIMEOUT_MS = 5_000;
const SHUTDOWN_POLL_INTERVAL_MS = 50;

export interface BrokerDiscoveryLike {
	pid: number;
	incarnation: string;
	url: string;
	token: string;
}

export interface RestartSdkBrokerOptions {
	agentDir: string;
	gracefulTimeoutMs?: number;
	/** Close the broker-hosted session processes before replacing the broker. */
	closeSessionHosts?: boolean;
}

export interface UnclosedSessionHost {
	sessionId: string;
	reason: string;
}

export interface RestartSdkBrokerResult {
	previousPid?: number;
	pid: number;
	closedSessionIds?: string[];
	/** Failure to discover hosted sessions before replacement; the broker still restarts. */
	sessionHostDiscoveryError?: string;
	/** Hosts that survived the close request; the replacement broker still restarts. */
	unclosedSessionHosts?: UnclosedSessionHost[];
}

export interface RestartSdkBrokerDeps {
	readDiscovery(agentDir: string, heartbeatTtlMs: number): Promise<BrokerDiscoveryLike | null>;
	/** Live sessions served by a `sdk session-host-internal` process; never interactive sessions. */
	listSessionHosts(discovery: BrokerDiscoveryLike): Promise<string[]>;
	closeSession(discovery: BrokerDiscoveryLike, sessionId: string): Promise<void>;
	shutdown(discovery: BrokerDiscoveryLike): Promise<void>;
	/** Identity-fenced SIGTERM for brokers that predate the `broker.shutdown` operation. */
	signal(discovery: BrokerDiscoveryLike): void;
	ensure(agentDir: string): Promise<BrokerDiscoveryLike>;
	sleep(ms: number): Promise<void>;
}

function isUnknownOperation(error: unknown): boolean {
	return (error as { code?: unknown } | null)?.code === "unknown_operation";
}

/**
 * Older published brokers answer `broker.shutdown` with `unknown_operation`; their
 * process still stops its published identity on SIGTERM, so fall back to that.
 */
async function stopPreviousBroker(
	agentDir: string,
	discovery: BrokerDiscoveryLike,
	deps: RestartSdkBrokerDeps,
): Promise<void> {
	try {
		await deps.shutdown(discovery);
	} catch (error) {
		if (isUnknownOperation(error)) {
			deps.signal(discovery);
			return;
		}
		// Another authenticated restart caller may have already retired this exact
		// identity. Only suppress the transport failure after discovery proves the
		// old pid/incarnation is no longer published; otherwise fail closed.
		const current = await deps.readDiscovery(agentDir, Number.POSITIVE_INFINITY);
		if (current?.pid === discovery.pid && current.incarnation === discovery.incarnation) throw error;
	}
}

/**
 * Session hosts outlive the broker that spawned them, so a broker-only restart keeps
 * serving whatever source those processes started with. Closing them through the live
 * broker reuses its verified-identity teardown instead of signalling pids from here.
 *
 * A host that refuses or cannot prove its teardown must not abort the restart: the
 * broker would keep serving the old source, which is the exact failure this flag
 * exists to prevent. Every host is attempted, and the survivors are reported so the
 * caller never mistakes a partial teardown for a clean one.
 */
async function closeSessionHosts(
	discovery: BrokerDiscoveryLike,
	deps: RestartSdkBrokerDeps,
): Promise<{ closed: string[]; unclosed: UnclosedSessionHost[] }> {
	const sessionIds = await deps.listSessionHosts(discovery);
	const closed: string[] = [];
	const unclosed: UnclosedSessionHost[] = [];
	for (const sessionId of sessionIds) {
		try {
			await deps.closeSession(discovery, sessionId);
			closed.push(sessionId);
		} catch (error) {
			unclosed.push({ sessionId, reason: reasonFrom(error) });
		}
	}
	return { closed, unclosed };
}

function reasonFrom(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	const message = error instanceof Error ? error.message : String(error);
	return typeof code === "string" && code.length > 0 ? `${code}: ${message}` : message;
}

/**
 * Stop the broker `discovery` names and wait, at most `gracefulTimeoutMs`, until it no longer
 * publishes that identity. Throws when it still does.
 */
export async function stopSdkBroker(
	agentDir: string,
	discovery: BrokerDiscoveryLike,
	deps: RestartSdkBrokerDeps,
	gracefulTimeoutMs = DEFAULT_GRACEFUL_TIMEOUT_MS,
): Promise<void> {
	await stopPreviousBroker(agentDir, discovery, deps);
	const deadline = Date.now() + gracefulTimeoutMs;
	while (Date.now() < deadline) {
		const current = await deps.readDiscovery(agentDir, Number.POSITIVE_INFINITY);
		if (!current || current.pid !== discovery.pid || current.incarnation !== discovery.incarnation) break;
		await deps.sleep(SHUTDOWN_POLL_INTERVAL_MS);
	}
	const current = await deps.readDiscovery(agentDir, Number.POSITIVE_INFINITY);
	if (current?.pid === discovery.pid && current.incarnation === discovery.incarnation) {
		throw new Error(`SDK broker pid ${discovery.pid} did not complete its authenticated shutdown.`);
	}
}

export async function restartSdkBroker(
	options: RestartSdkBrokerOptions,
	deps: RestartSdkBrokerDeps,
): Promise<RestartSdkBrokerResult> {
	const gracefulTimeoutMs = options.gracefulTimeoutMs ?? DEFAULT_GRACEFUL_TIMEOUT_MS;
	if (!Number.isSafeInteger(gracefulTimeoutMs) || gracefulTimeoutMs <= 0) {
		throw new Error("gracefulTimeoutMs must be a positive safe integer.");
	}
	// Attach-only: an external supervisor owns this broker. Refuse before closing hosts
	// or stopping the incumbent, because no replacement may be started from here.
	if (isBrokerAttachOnly())
		throw new Error(
			`SDK broker restart refused: ${SDK_BROKER_AUTOSTART_ENV}=0 means an external supervisor owns the broker; restart it through that supervisor.`,
		);

	const previous = await deps.readDiscovery(options.agentDir, Number.POSITIVE_INFINITY);
	let closedSessionIds: string[] | undefined;
	let sessionHostDiscoveryError: string | undefined;
	let unclosedSessionHosts: UnclosedSessionHost[] | undefined;
	if (previous) {
		if (options.closeSessionHosts) {
			try {
				const outcome = await closeSessionHosts(previous, deps);
				closedSessionIds = outcome.closed;
				if (outcome.unclosed.length > 0) unclosedSessionHosts = outcome.unclosed;
			} catch (error) {
				sessionHostDiscoveryError = reasonFrom(error);
			}
		}
		await stopSdkBroker(options.agentDir, previous, deps, gracefulTimeoutMs);
	}

	const replacement = await deps.ensure(options.agentDir);
	if (previous && replacement.pid === previous.pid && replacement.incarnation === previous.incarnation) {
		throw new Error("SDK broker restart returned the previous process identity.");
	}
	return {
		...(previous ? { previousPid: previous.pid } : {}),
		pid: replacement.pid,
		...(closedSessionIds ? { closedSessionIds } : {}),
		...(sessionHostDiscoveryError ? { sessionHostDiscoveryError } : {}),
		...(unclosedSessionHosts ? { unclosedSessionHosts } : {}),
	};
}
