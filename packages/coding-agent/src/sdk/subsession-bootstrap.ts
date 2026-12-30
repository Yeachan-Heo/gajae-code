import type { AgentEvent } from "@gajae-code/agent-core";
import type { AsyncJobManager } from "../async/job-manager";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";
import type { ParentCapabilityGrant } from "./broker/parent-capability";
import { PersistentParentBrokerConnection } from "./lifecycle/parent-connection";
import { SessionRouter, type SessionRouterOptions } from "./router/session-router";
import { RouterSubsessionParentAuthority } from "./router/subsession-child";
import {
	type HostedFocusTarget,
	type HostedSessionSummary,
	type RetainedSubsessionSummary,
	type SubsessionGraphChild,
	type SubsessionReceipt,
	SubsessionService,
	type SubsessionSpawnInput,
	type SubsessionTranscriptPage,
	type SubsessionTurn,
} from "./subsession-service";
import type { TurnResultPage } from "./turn-result";

interface Bootstrap {
	agentDir: string;
	cwd: string;
	sessionManager: SessionManager;
	allowPersistedChildren: boolean;
	grant: ParentCapabilityGrant;
	jobs: { manager: AsyncJobManager; ownerId: string };
	/** Mints a fresh authority after Broker loss; the revoked grant/socket is never reused. */
	renewGrant?: () => Promise<ParentCapabilityGrant | undefined>;
	/** Installs the replacement grant for challenge verification; false rejects it. */
	activateGrant?: (grant: ParentCapabilityGrant) => boolean;
}

interface ServiceBootstrap extends Bootstrap {
	onConnectionLost?: () => void;
}

const serviceConnections = new WeakMap<SubsessionService, () => Promise<void>>();

export function createSubsessionService(
	options: ServiceBootstrap,
	createRouter: (options: SessionRouterOptions) => SessionRouter = config => new SessionRouter(config),
): SubsessionService {
	const { agentDir, sessionManager, cwd, grant } = options;
	const admitted = new Set<string>();
	const router = createRouter({
		agentDir,
		observer: true,
		turnStream: true,
		subsessionRouter: true,
		attachFilter: id => admitted.has(id),
	});
	const owner = new PersistentParentBrokerConnection(agentDir, sessionManager.getSessionId(), cwd, grant, () => {
		admitted.clear();
		options.onConnectionLost?.();
		// Transition cleanup joins the same disposal promise and surfaces any failure.
		void service.dispose().catch(() => {});
	});
	const authority = new RouterSubsessionParentAuthority(owner, router, cwd, async id => {
		owner.assertCurrent();
		admitted.add(id);
		await router.start();
	});
	const service: SubsessionService = new SubsessionService(
		authority,
		{
			connect: () => owner.connect(),
			assertCurrent: () => owner.assertCurrent(),
			relations: () => owner.relations(),
			async close() {
				admitted.clear();
				try {
					await owner.close();
				} finally {
					await router.stop();
				}
			},
		},
		options,
	);
	serviceConnections.set(service, async () => {
		await owner.connect();
		owner.assertCurrent();
	});
	return service;
}

// Never put a grant, transport or disposable service on extension-facing session objects.
type SessionSubsessions = Omit<SubsessionService, "dispose">;
const services = new WeakMap<AgentSession, SessionSubsessions>();

export function sessionSubsessions(session: AgentSession): SessionSubsessions | undefined {
	return session.isDisposed ? undefined : services.get(session);
}

export function bindSessionSubsessions(session: AgentSession, options: Bootstrap): () => Promise<void> {
	if (services.has(session)) throw new Error("Session already owns a subsession service.");
	let closed = false;
	let lost = false;
	let generation = 0;
	let recovering: Promise<void> | undefined;
	let activeGrant: ParentCapabilityGrant | undefined = options.grant;
	const rosterListeners = new Set<() => void>();
	let detachRoster: (() => void) | undefined;

	const makeService = (grant: ParentCapabilityGrant, onLost?: () => void): SubsessionService => {
		const token = ++generation;
		return createSubsessionService({
			...options,
			grant,
			onConnectionLost: () => {
				if (closed || token !== generation) return;
				lost = true;
				onLost?.();
			},
		});
	};
	const attachRoster = (service: SubsessionService): void => {
		detachRoster?.();
		detachRoster = service.onRosterChange(() => {
			for (const listener of [...rosterListeners]) {
				try {
					listener();
				} catch {
					// Observation must not interrupt lifecycle transitions or other listeners.
				}
			}
		});
	};
	let activeService = makeService(options.grant);
	attachRoster(activeService);

	const acceptRecoveredService = async (
		service: SubsessionService,
		grant: ParentCapabilityGrant,
		candidateLost: () => boolean,
	): Promise<void> => {
		if (options.activateGrant && !options.activateGrant(grant)) {
			grant.revoke();
			await service.dispose().catch(() => {});
			return;
		}
		try {
			const connect = serviceConnections.get(service);
			if (!connect) throw new Error("Subsession service connection is unavailable.");
			await connect();
		} catch {
			grant.revoke();
			await service.dispose().catch(() => {});
			return;
		}
		if (closed || candidateLost()) {
			grant.revoke();
			await service.dispose().catch(() => {});
			return;
		}
		const previousService = activeService;
		const previousGrant = activeGrant;
		activeService = service;
		activeGrant = grant;
		lost = false;
		attachRoster(service);
		if (previousGrant && previousGrant !== grant) previousGrant.revoke();
		if (previousService !== service) void previousService.dispose().catch(() => {});
	};

	const recover = async (): Promise<void> => {
		if (closed || !lost || !options.renewGrant) return;
		if (recovering) {
			await recovering;
			return;
		}
		const run = async (): Promise<void> => {
			let nextGrant: ParentCapabilityGrant | undefined;
			let nextService: SubsessionService | undefined;
			try {
				nextGrant = await options.renewGrant?.();
				if (!nextGrant) return;
				if (closed) {
					nextGrant.revoke();
					return;
				}
				let candidateLost = false;
				nextService = makeService(nextGrant, () => {
					candidateLost = true;
				});
				if (closed) {
					nextGrant.revoke();
					await nextService.dispose().catch(() => {});
					return;
				}
				await acceptRecoveredService(nextService, nextGrant, () => candidateLost);
			} catch {
				nextGrant?.revoke();
				await nextService?.dispose().catch(() => {});
			}
		};
		const pending = run();
		recovering = pending;
		try {
			await pending;
		} finally {
			if (recovering === pending) recovering = undefined;
		}
	};

	const bound: SessionSubsessions = Object.freeze({
		agentDir: activeService.agentDir,
		spawn: (input: SubsessionSpawnInput, signal?: AbortSignal): Promise<SubsessionReceipt> =>
			activeService.spawn(input, signal),
		reconcile: (reference: string, signal?: AbortSignal): Promise<SubsessionReceipt> =>
			activeService.reconcile(reference, signal),
		prompt: (
			handle: string,
			prompt: string,
			requestKey: string,
			expectedTurn?: SubsessionTurn | null,
		): Promise<SubsessionTurn> => activeService.prompt(handle, prompt, requestKey, expectedTurn),
		steer: (
			handle: string,
			turn: SubsessionTurn,
			prompt: string,
			requestKey: string,
		): Promise<"queued" | "acknowledged"> => activeService.steer(handle, turn, prompt, requestKey),
		wait: (
			handle: string,
			turn: SubsessionTurn,
			timeoutMs?: number,
			signal?: AbortSignal,
		): Promise<{ status: "terminal" | "timeout"; result?: TurnResultPage }> =>
			activeService.wait(handle, turn, timeoutMs, signal),
		result: (handle: string, turn: SubsessionTurn): Promise<TurnResultPage> => activeService.result(handle, turn),
		read: (handle: string, input?: { cursor?: string; limit?: number }): Promise<SubsessionTranscriptPage> =>
			activeService.read(handle, input),
		cancel: (
			handle: string,
			selection: { scope: "turn"; turn: SubsessionTurn } | { scope: "session" },
		): Promise<string> => activeService.cancel(handle, selection),
		list: (input?: {
			offset?: number;
			limit?: number;
		}): {
			children: readonly SubsessionReceipt[];
			nextOffset?: number;
		} => activeService.list(input),
		roster: (): readonly HostedSessionSummary[] => activeService.roster(),
		focusRoster: (): HostedFocusTarget[] => activeService.focusRoster(),
		retainedRoster: (): readonly RetainedSubsessionSummary[] => activeService.retainedRoster(),
		knownChildLinks: (): readonly SubsessionGraphChild[] => activeService.knownChildLinks(),
		loadRetainedChildren: async (): Promise<readonly RetainedSubsessionSummary[]> => {
			if (!closed && lost && options.renewGrant) await recover();
			return await activeService.loadRetainedChildren();
		},
		assertFocus: (target: HostedFocusTarget): void => activeService.assertFocus(target),
		subscribeFocus: (target: HostedFocusTarget, listener: (event?: AgentEvent) => void): (() => void) =>
			activeService.subscribeFocus(target, listener),
		onRosterChange: (listener: () => void): (() => void) => {
			rosterListeners.add(listener);
			return () => {
				rosterListeners.delete(listener);
			};
		},
	});

	let unregisterTransition: () => void = () => {};
	const cleanup = async () => {
		closed = true;
		if (services.get(session) === bound) services.delete(session);
		options.grant.revoke();
		activeGrant?.revoke();
		activeGrant = undefined;
		detachRoster?.();
		detachRoster = undefined;
		rosterListeners.clear();
		const pendingRecovery = recovering;
		try {
			await activeService.dispose();
			if (pendingRecovery) await pendingRecovery;
		} finally {
			unregisterTransition();
		}
	};
	const registeredUnregister = session.registerToolSessionTransitionCleanup(cleanup);
	if (typeof registeredUnregister === "function") unregisterTransition = registeredUnregister;
	services.set(session, bound);
	return cleanup;
}
