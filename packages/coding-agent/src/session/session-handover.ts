/**
 * Continue here (session single-owner design §12 "hand over to the TUI", §13 L1): a session held by
 * a broker-launched host is closed through the broker, between turns, and claimed by this process,
 * so this process becomes its one writer. Remote clients attached to the host (ACP bridges, chat
 * daemons) re-attach to this process's endpoint through the broker; they never block the close.
 */
import { randomUUID } from "node:crypto";
import { logger } from "@gajae-code/utils";
import { endpointIncarnation } from "../sdk/broker/endpoint-authority";
import { processIncarnation } from "../sdk/broker/process-incarnation";
import {
	DIRECT_SESSION_REGISTRATION_ATTEMPTS,
	type IndexedSession,
	isTransientSessionIndexLockError,
	resolveSessionLocator,
	SessionIndex,
	type SessionLocatorV2,
} from "../sdk/broker/session-index";
import { createBrokerSessionLifecycleService } from "../sdk/lifecycle/broker-client";
import { attemptSessionClaim, claimRefusal, type ResolvedSessionOwnership } from "./internal/session-claim-set";
import {
	probeSessionOwner,
	SessionHeldError,
	type SessionOwnerClaim,
	type SessionOwnerProbe,
	type SessionOwnerSurface,
} from "./session-ownership";

/** The host Continue here closes: its index row's endpoint authority, and where remote clients look for it. */
export interface SessionHandoverTarget {
	readonly sessionId: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly endpointGeneration: number;
	readonly endpointIncarnation: string;
}

/**
 * `closed` permits proceeding; the host may already have been absent. A claim is optional
 * when locking fails open, is disabled or exempt, or a conflict is not enforced. Hold any
 * claim through the following open or switch and release it in `finally`.
 */
export type SessionHandoverOutcome =
	| { readonly kind: "closed"; readonly claim: SessionOwnerClaim | undefined }
	| { readonly kind: "refused"; readonly message: string };

export const SESSION_HANDOVER_BUSY_MESSAGE = "The session is running a turn; try again when it finishes.";

const HANDOVER_ACTOR = { id: "gjc-continue-here", namespace: "session:handover" } as const;
/** This process's generation-0 index row for the session while it takes it over. */
interface FenceRow {
	readonly sessionId: string;
	readonly locator: SessionLocatorV2;
	readonly endpointGeneration: 0;
	readonly pid: number;
	readonly processIncarnation?: string;
}
/** An idle close waits up to three bounded teardown windows (graceful, SIGTERM, SIGKILL) before it answers. */
const HANDOVER_CLOSE_TIMEOUT_MS = 30_000;
/**
 * Holder surfaces a broker-launched host claims as. A host claims the session before its index row
 * and endpoint are published, so for these the warning waits for the row before it decides.
 */
const BROKER_HOST_SURFACES: ReadonlySet<SessionOwnerSurface> = new Set(["sdk-host", "acp-host"]);
/**
 * Longest the warning waits for a host that holds the claim to publish its row. A UX cap below the
 * host readiness budget (`DEFAULT_READINESS_TIMEOUT_MS`, 10 s); a host slower than this gets
 * Fork/Cancel.
 */
const HOST_PUBLICATION_WAIT_MS = 8_000;
const HOST_PUBLICATION_POLL_MS = 100;

export interface SessionHandoverWaitOptions {
	/** Ends the wait at the next poll: the caller was cancelled or is exiting. */
	readonly signal?: AbortSignal;
	/** Called once, when the warning starts waiting for the host to publish. */
	readonly onWaiting?: () => void;
}

/** The held-session warning's input for a refusal, as it stands after any wait. */
export interface SessionHandoverCheck {
	/** Who to warn about now; `undefined` once nothing holds the session, so it opens as unheld. */
	readonly error: SessionHeldError | undefined;
	/** The host Continue here closes, when it is offered for `error`. */
	readonly target: SessionHandoverTarget | undefined;
}

type HandoverLookup =
	| { readonly kind: "found"; readonly target: SessionHandoverTarget }
	| { readonly kind: "none" }
	/** The holder let go during the wait; the probe says who holds the session now. */
	| { readonly kind: "let-go"; readonly probe: SessionOwnerProbe };

const NO_TARGET: HandoverLookup = { kind: "none" };

/**
 * Whether Continue here is offered for `error`, and for which host: the holder must be the live,
 * broker-launched host in the session index (its row carries a `lifecycleRequestId`, design §13
 * L1), not a terminal, the app or an embedding. The surface label in the holder record does not
 * decide it.
 *
 * A host claims before it publishes (a remote resume that reached the broker first, design §13
 * H3), so when the holder claimed as a host and its row is not there yet, this waits for the row,
 * at most {@link HOST_PUBLICATION_WAIT_MS}, while that host still holds the session and has not
 * published an endpoint. A holder that let go meanwhile is not warned about: a free session opens
 * as unheld, and a new holder is looked up once, without waiting.
 */
export async function checkSessionHandover(
	error: SessionHeldError,
	agentDir: string,
	options: SessionHandoverWaitOptions = {},
): Promise<SessionHandoverCheck> {
	const waitMs = error.holder && BROKER_HOST_SURFACES.has(error.holder.surface) ? HOST_PUBLICATION_WAIT_MS : 0;
	const looked = await lookUpHandoverTarget(error, agentDir, waitMs, options);
	if (looked.kind === "found") return { error, target: looked.target };
	if (looked.kind === "none") return { error, target: undefined };
	const { probe } = looked;
	if (probe.state === "free" || (probe.state === "held" && probe.self)) return { error: undefined, target: undefined };
	if (probe.state !== "held") return { error, target: undefined };
	const current = new SessionHeldError(error.sessionId, probe.holder);
	const next = await lookUpHandoverTarget(current, agentDir, 0);
	return { error: current, target: next.kind === "found" ? next.target : undefined };
}

async function lookUpHandoverTarget(
	error: SessionHeldError,
	agentDir: string,
	waitMs: number,
	options: SessionHandoverWaitOptions = {},
): Promise<HandoverLookup> {
	const holder = error.holder;
	if (!holder || holder.host !== undefined) return NO_TARGET;
	const deadline = Date.now() + waitMs;
	try {
		const index = new SessionIndex(agentDir);
		await index.refresh();
		let waiting = false;
		for (;;) {
			const rows = index
				.listSessions(undefined, new Set([error.sessionId]))
				.sessions.filter(row => row.sessionId === error.sessionId && row.live && row.pid === holder.pid);
			const target = handoverTargetIn(rows, error.sessionId, agentDir);
			if (target) return { kind: "found", target };
			// A published endpoint without a lifecycle identity is not a launched host: nothing to wait for.
			if (Date.now() >= deadline || options.signal?.aborted || rows.some(row => row.endpointGeneration > 0))
				return NO_TARGET;
			const probe = await probeSessionOwner(error.sessionId);
			if (!(probe.state === "held" && !probe.self && probe.holder?.pid === holder.pid))
				return { kind: "let-go", probe };
			if (!waiting) {
				waiting = true;
				options.onWaiting?.();
			}
			await Bun.sleep(HOST_PUBLICATION_POLL_MS);
			if (options.signal?.aborted) return NO_TARGET;
			await index.refreshIfChanged();
		}
	} catch (failure) {
		logger.warn("Could not read the session index for Continue here", { error: String(failure) });
		return NO_TARGET;
	}
}

function handoverTargetIn(
	rows: readonly IndexedSession[],
	sessionId: string,
	agentDir: string,
): SessionHandoverTarget | undefined {
	for (const row of rows) {
		if (row.lifecycleRequestId === undefined) continue;
		const incarnation = endpointIncarnation(row, sessionId);
		if (!incarnation) continue;
		return {
			sessionId,
			agentDir,
			cwd: row.locator.cwd,
			endpointGeneration: row.endpointGeneration,
			endpointIncarnation: incarnation,
		};
	}
	return undefined;
}

/**
 * Hand the session over to this process (design §13 L1):
 * 1. A generation-0 row for this process fences the gap, so a remote resume after the host exits
 *    sees the session live and waits instead of launching another host.
 * 2. The broker closes the host only between turns (`ifIdle`, atomic in the host); a running turn
 *    or work lease answers `busy`. It answers once the host process has exited.
 * 3. This process claims the session. From here the broker's resume waits on the claim until this
 *    process publishes its endpoint, so the fence row is withdrawn on every outcome.
 *
 * The host is looked up again on every attempt, without waiting (the warning already waited for
 * it), so a retry after `busy` uses its current endpoint authority; a host that has exited
 * meanwhile leaves only the claim to take.
 */
export async function handOverSession(
	error: SessionHeldError,
	agentDir: string,
	ownership: ResolvedSessionOwnership,
): Promise<SessionHandoverOutcome> {
	const looked = await lookUpHandoverTarget(error, agentDir, 0);
	if (looked.kind !== "found") return await claimHandedOver(error.sessionId, ownership);
	const { target } = looked;
	const index = new SessionIndex(agentDir);
	const incarnation = processIncarnation(process.pid);
	// Set before the append: an append can reject after its row is durable, so a row that was only
	// attempted is withdrawn too.
	let fence: FenceRow | undefined;
	try {
		fence = {
			sessionId: target.sessionId,
			locator: await resolveSessionLocator(target.cwd, agentDir),
			endpointGeneration: 0,
			pid: process.pid,
			...(incarnation ? { processIncarnation: incarnation } : {}),
		};
		await index.append({ type: "host_registered", ...fence });
	} catch (failure) {
		logger.warn("Continue here could not fence the session handover", { error: String(failure) });
		if (fence) await withdrawFence(index, fence);
		return { kind: "refused", message: "The session index could not be updated to hand the session over." };
	}
	try {
		return (await closeIdleHost(target)) ?? (await claimHandedOver(target.sessionId, ownership));
	} catch (failure) {
		logger.warn("Continue here could not claim the session", { error: String(failure) });
		return { kind: "refused", message: "The session host closed, but this terminal could not claim the session." };
	} finally {
		await withdrawFence(index, fence);
	}
}

/** Withdraw the fence row, retrying lock contention as the direct-session registration does. */
async function withdrawFence(index: SessionIndex, fence: FenceRow): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await index.append({ type: "host_unregistered", ...fence });
			return;
		} catch (failure) {
			if (!isTransientSessionIndexLockError(failure) || attempt >= DIRECT_SESSION_REGISTRATION_ATTEMPTS) {
				logger.warn("Could not withdraw the Continue here fence row", { error: String(failure) });
				return;
			}
			await Bun.sleep(50 * attempt);
		}
	}
}

async function claimHandedOver(
	sessionId: string,
	ownership: ResolvedSessionOwnership,
): Promise<SessionHandoverOutcome> {
	// A cover for the open or switch that follows: that open's own claim releases it when it lands.
	const attempt = await attemptSessionClaim(ownership, sessionId, undefined, { admission: true });
	const refusal = claimRefusal(ownership, sessionId, attempt);
	if (refusal) return { kind: "refused", message: refusal.operatorMessage };
	return { kind: "closed", claim: attempt.status === "claimed" ? attempt.claim : undefined };
}

async function closeIdleHost(target: SessionHandoverTarget): Promise<SessionHandoverOutcome | undefined> {
	try {
		const outcome = await createBrokerSessionLifecycleService(target.agentDir).close({
			actor: HANDOVER_ACTOR,
			capability: "session.close",
			// A fresh key per attempt: the broker replays a recorded refusal for a reused one.
			requestKey: `continue-here:${target.sessionId}:${randomUUID()}`,
			target: {
				sessionId: target.sessionId,
				endpointGeneration: target.endpointGeneration,
				endpointIncarnation: target.endpointIncarnation,
				ifIdle: true,
			},
			timeoutMs: HANDOVER_CLOSE_TIMEOUT_MS,
		});
		if (outcome.ok) return undefined;
		if (outcome.error.code === "busy") return { kind: "refused", message: SESSION_HANDOVER_BUSY_MESSAGE };
		logger.warn("Continue here: the broker did not close the session host", { code: outcome.error.code });
		return { kind: "refused", message: `The session host could not be closed (${outcome.error.code}).` };
	} catch (failure) {
		logger.warn("Continue here: the session close request failed", { error: String(failure) });
		return { kind: "refused", message: "The session host could not be reached to close it." };
	}
}
