import type { AsyncJobManager } from "../async/job-manager";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";
import type { ParentCapabilityGrant } from "./broker/parent-capability";
import { PersistentParentBrokerConnection } from "./lifecycle/parent-connection";
import { SessionRouter, type SessionRouterOptions } from "./router/session-router";
import { RouterSubsessionParentAuthority } from "./router/subsession-child";
import { SubsessionService } from "./subsession-service";

interface Bootstrap {
	agentDir: string;
	cwd: string;
	sessionManager: SessionManager;
	allowPersistedChildren: boolean;
	grant: ParentCapabilityGrant;
	jobs: { manager: AsyncJobManager; ownerId: string };
}

export function createSubsessionService(
	options: Bootstrap,
	createRouter: (options: SessionRouterOptions) => SessionRouter = config => new SessionRouter(config),
): SubsessionService {
	const { agentDir, sessionManager, cwd, grant } = options;
	const admitted = new Set<string>();
	const router = createRouter({ agentDir, observer: true, turnStream: true, attachFilter: id => admitted.has(id) });
	const owner = new PersistentParentBrokerConnection(agentDir, sessionManager.getSessionId(), cwd, grant, () => {
		admitted.clear();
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
	const service = createSubsessionService(options);
	const bound = Object.freeze({
		agentDir: service.agentDir,
		spawn: service.spawn.bind(service),
		reconcile: service.reconcile.bind(service),
		prompt: service.prompt.bind(service),
		steer: service.steer.bind(service),
		wait: service.wait.bind(service),
		result: service.result.bind(service),
		read: service.read.bind(service),
		cancel: service.cancel.bind(service),
		list: service.list.bind(service),
		roster: service.roster.bind(service),
		focusRoster: service.focusRoster.bind(service),
		retainedRoster: service.retainedRoster.bind(service),
		knownChildLinks: service.knownChildLinks.bind(service),
		loadRetainedChildren: service.loadRetainedChildren.bind(service),
		assertFocus: service.assertFocus.bind(service),
		subscribeFocus: service.subscribeFocus.bind(service),
		onRosterChange: service.onRosterChange.bind(service),
	});
	let unregisterTransition: () => void = () => {};
	const cleanup = async () => {
		if (services.get(session) === bound) services.delete(session);
		options.grant.revoke();
		try {
			await service.dispose();
		} finally {
			unregisterTransition();
		}
	};
	const registeredUnregister = session.registerToolSessionTransitionCleanup(cleanup);
	if (typeof registeredUnregister === "function") unregisterTransition = registeredUnregister;
	services.set(session, bound);
	return cleanup;
}
