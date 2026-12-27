import { type AgentRef, AgentRegistry, MAIN_AGENT_ID, type RegisterInput } from "../registry/agent-registry";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "./session";

// Ordinary SDK helpers (e.g. the agent dashboard) can already run alongside
// their implicit process root. Explicitly shared IDs must exclude both kinds
// of startup, including an implicit root joining AgentRegistry.global().
const starting = new WeakMap<AgentRegistry, Map<string, { shared: boolean; count: number }>>();
const sharedRefs = new WeakSet<AgentRef>();
const handoffs = new WeakMap<CreateAgentSessionOptions, AgentRegistration>();

// Task counters are local to a root, but IRC addresses share a flat registry.
// Call immediately before createAgentSession reserves the chosen address.
export function availableTaskAgentId(registry: AgentRegistry, taskId: string): string {
	const pending = starting.get(registry);
	let candidate = taskId;
	for (let suffix = 2; pending?.has(candidate) || registry.get(candidate); suffix++) {
		candidate = `${taskId}-${suffix}`;
	}
	return candidate;
}

export class AgentRegistration {
	readonly registry: AgentRegistry;
	readonly id: string;
	readonly #shared: boolean;
	readonly #embeddedRoot: boolean;
	#ref?: AgentRef;

	constructor(options: CreateAgentSessionOptions, origin: "sdk" | "embedded") {
		this.#embeddedRoot = origin === "embedded";
		this.registry = options.agentRegistry ?? AgentRegistry.global();
		this.id = options.agentId ?? options.parentTaskPrefix ?? MAIN_AGENT_ID;
		this.#shared = options.agentRegistry !== undefined;
		let pending = starting.get(this.registry);
		if (!pending) {
			pending = new Map();
			starting.set(this.registry, pending);
		}
		const slot = pending.get(this.id);
		if (slot?.shared || (slot && this.#shared)) this.#duplicate();
		this.#checkAvailable();
		if (slot) slot.count++;
		else pending.set(this.id, { shared: this.#shared, count: 1 });
	}

	#duplicate(): never {
		throw new Error(`Agent ID "${this.id}" is already in use in this registry`);
	}

	#checkAvailable(): void {
		const current = this.registry.get(this.id);
		if (current && (this.#shared || sharedRefs.has(current))) this.#duplicate();
	}

	finishStartup(): void {
		const pending = starting.get(this.registry);
		const slot = pending?.get(this.id);
		if (slot && --slot.count === 0) pending?.delete(this.id);
	}

	register(input: Omit<RegisterInput, "id">): void {
		// A direct registry user may have registered during asynchronous startup.
		this.#checkAvailable();
		this.#ref = this.registry.register({ ...input, id: this.id });
		if (this.#shared) sharedRefs.add(this.#ref);
	}

	attach(session: CreateAgentSessionResult["session"], file: string | null): void {
		if (this.registry.get(this.id) === this.#ref) this.registry.attachSession(this.id, session, file);
		// A direct registry replacement must not abort ordinary SDK recovery after
		// publication. An embedded root, however, requires its reserved IRC address.
		else if (this.#embeddedRoot) this.#duplicate();
	}

	unregister(): void {
		if (this.#ref && this.registry.get(this.id) === this.#ref) this.registry.unregister(this.id);
	}
}

// The injected factory may await before delegating to the SDK. Only that
// exact options object can consume the reservation, and only once.
export async function startEmbeddedRoot(
	options: CreateAgentSessionOptions,
	createSession: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>,
): Promise<CreateAgentSessionResult> {
	const registration = new AgentRegistration(options, "embedded");
	handoffs.set(options, registration);
	try {
		return await createSession(options);
	} finally {
		if (handoffs.delete(options)) registration.finishStartup();
	}
}

export function beginAgentRegistration(options: CreateAgentSessionOptions): AgentRegistration {
	const registration = handoffs.get(options);
	if (!registration) return new AgentRegistration(options, "sdk");
	handoffs.delete(options);
	return registration;
}
