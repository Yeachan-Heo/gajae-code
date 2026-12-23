import { randomBytes } from "node:crypto";
import type { VerifiedParentHost } from "./parent-capability";
import type { SpawnAuthorityV1 } from "./spawn-authority";

/** Process-local identity minted by the Broker, never serialized or accepted from a payload. */
export type BrokerConnectionIdentity = Readonly<object>;

export interface ParentEnrollmentInput {
	ownerSessionId: string;
	epoch: string;
	capability: string;
	cwd: string;
	contextRequired?: boolean;
}

/** Revocation fences context installation and provides the scoped seed cancellation hook. */
export class ParentConnectionLease {
	readonly #controller = new AbortController();
	readonly #connection: BrokerConnectionIdentity;
	readonly host: Readonly<VerifiedParentHost>;
	readonly epoch: string;
	readonly id = randomBytes(32).toString("base64url");

	constructor(connection: BrokerConnectionIdentity, host: VerifiedParentHost, epoch: string) {
		this.#connection = connection;
		this.host = Object.freeze({ ...host });
		this.epoch = epoch;
	}

	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	assertCurrent(connection: BrokerConnectionIdentity): void {
		if (this.signal.aborted || connection !== this.#connection) throw new Error("Parent connection is not owned.");
	}

	revoke(): void {
		this.#controller.abort();
	}

	/** The final install must be synchronous: revocation cannot interleave with its commit. */
	async install<T>(
		connection: BrokerConnectionIdentity,
		prepare: (signal: AbortSignal) => Promise<T>,
		commit: (value: T) => void,
	): Promise<void> {
		this.assertCurrent(connection);
		const value = await prepare(this.signal);
		this.assertCurrent(connection);
		commit(value);
	}
}

export interface ParentConnectionsOptions {
	onChildLeaseRevoked?: (lifecycleIdentity: string, lease: ParentConnectionLease) => void;
}

/** Ownership is intentionally lost across Broker restart, even if the same host reconnects. */
export class ParentConnections {
	readonly #onChildLeaseRevoked: ((lifecycleIdentity: string, lease: ParentConnectionLease) => void) | undefined;
	readonly #connections = new Map<BrokerConnectionIdentity, Set<ParentConnectionLease>>();
	readonly #disconnect = new Map<BrokerConnectionIdentity, () => void>();
	readonly #parents = new Map<string, ParentConnectionLease>();
	readonly #epochs = new Map<string, Set<string>>();
	readonly #children = new Map<string, ParentConnectionLease>();
	readonly #acceptedOrder = new Map<string, number>();
	readonly #verify = new WeakMap<ParentConnectionLease, (cwd: string) => Promise<VerifiedParentHost | undefined>>();
	#verificationOrder = 0;

	constructor(options: ParentConnectionsOptions = {}) {
		this.#onChildLeaseRevoked = options.onChildLeaseRevoked;
	}

	open(disconnect: () => void): BrokerConnectionIdentity {
		const connection = Object.freeze({});
		this.#connections.set(connection, new Set());
		this.#disconnect.set(connection, disconnect);
		return connection;
	}

	close(connection: BrokerConnectionIdentity): void {
		const leases = this.#connections.get(connection);
		const disconnect = this.#disconnect.get(connection);
		this.#connections.delete(connection);
		this.#disconnect.delete(connection);
		for (const lease of leases ?? []) lease.revoke();
		disconnect?.();
	}

	async enroll(
		connection: BrokerConnectionIdentity | undefined,
		input: ParentEnrollmentInput,
		verify: (input: ParentEnrollmentInput) => Promise<VerifiedParentHost | undefined>,
	): Promise<ParentConnectionLease> {
		if (!connection || !this.#connections.has(connection)) throw new Error("Parent connection is not owned.");
		const order = ++this.#verificationOrder;
		const host = await verify(input);
		const leases = this.#connections.get(connection);
		if (!host || !leases) throw new Error("Parent enrollment is unavailable.");
		if ((this.#acceptedOrder.get(host.ownerSessionId) ?? 0) > order)
			throw new Error("Parent enrollment was superseded.");
		const prior = this.#parents.get(host.ownerSessionId);
		if (prior?.epoch === input.epoch) {
			prior.assertCurrent(connection);
			return prior;
		}
		if (leases.size > 0) throw new Error("Parent connection is already enrolled.");
		const epochs = this.#epochs.get(host.ownerSessionId) ?? new Set<string>();
		if (epochs.has(input.epoch)) throw new Error("Parent enrollment has been revoked.");
		epochs.add(input.epoch);
		this.#epochs.set(host.ownerSessionId, epochs);
		this.#acceptedOrder.set(host.ownerSessionId, order);
		prior?.revoke();
		const lease = new ParentConnectionLease(connection, host, input.epoch);
		const enrollment = { ...input };
		this.#verify.set(lease, cwd => verify({ ...enrollment, cwd, contextRequired: true }));
		lease.signal.addEventListener(
			"abort",
			() => {
				this.#verify.delete(lease);
				this.close(connection);
			},
			{ once: true },
		);
		leases.add(lease);
		this.#parents.set(host.ownerSessionId, lease);
		return lease;
	}

	/** Resolve the enrolled socket's current lease without re-verifying parent context. */
	activeLease(connection: BrokerConnectionIdentity | undefined): ParentConnectionLease {
		if (!connection) throw new Error("Parent connection is not owned.");
		const leases = this.#connections.get(connection);
		if (leases?.size !== 1) throw new Error("Parent connection is not enrolled.");
		const lease = [...leases][0]!;
		lease.assertCurrent(connection);
		return lease;
	}

	/** The socket selects its lease; payload identities never participate in admission. */
	async authorize(
		connection: BrokerConnectionIdentity | undefined,
		cwd: string,
	): Promise<{
		lease: ParentConnectionLease;
		host: VerifiedParentHost;
	}> {
		if (!connection) throw new Error("Parent connection is not owned.");
		const leases = this.#connections.get(connection);
		if (leases?.size !== 1) throw new Error("Parent connection is not enrolled.");
		const lease = [...leases][0]!;
		lease.assertCurrent(connection);
		const host = await this.#verify.get(lease)?.(cwd);
		lease.assertCurrent(connection);
		if (
			!host?.context ||
			host.ownerSessionId !== lease.host.ownerSessionId ||
			host.ownerEndpointGeneration !== lease.host.ownerEndpointGeneration ||
			host.ownerPid !== lease.host.ownerPid ||
			host.ownerIncarnation !== lease.host.ownerIncarnation ||
			host.ownerCwd !== lease.host.ownerCwd ||
			host.ownerStateRoot !== lease.host.ownerStateRoot
		)
			throw new Error(
				"Parent context is unavailable. Use persisted auth login without runtime API keys, credential selectors or client-backed tools.",
			);
		return { lease, host };
	}

	/** Admission must bind before publishing ownership or handing off a seed. Never rebind a lifecycle. */
	bindChild(connection: BrokerConnectionIdentity, lease: ParentConnectionLease, lifecycleIdentity: string): void {
		lease.assertCurrent(connection);
		if (!this.#connections.get(connection)?.has(lease)) throw new Error("Parent connection is not owned.");
		const prior = this.#children.get(lifecycleIdentity);
		if (prior && prior !== lease) throw new Error("Child already belongs to another parent connection.");
		this.#children.set(lifecycleIdentity, lease);
		if (prior === lease) return;
		const revoked = () => {
			if (this.#children.get(lifecycleIdentity) === lease) this.#onChildLeaseRevoked?.(lifecycleIdentity, lease);
		};
		lease.signal.addEventListener("abort", revoked, { once: true });
		if (lease.signal.aborted) revoked();
	}

	owns(authority: SpawnAuthorityV1): boolean {
		const lease = this.#children.get(authority.lifecycleIdentity);
		if (!lease || lease.signal.aborted || authority.ownerKind !== "parent") return false;
		const host = lease.host;
		return (
			host.ownerSessionId === authority.ownerSessionId &&
			host.ownerEndpointGeneration === authority.ownerEndpointGeneration &&
			host.ownerPid === authority.ownerPid &&
			host.ownerIncarnation === authority.ownerIncarnation &&
			host.ownerCwd === authority.ownerCwd &&
			host.ownerStateRoot === authority.ownerStateRoot
		);
	}

	childLease(connection: BrokerConnectionIdentity | undefined, lifecycleIdentity: string): ParentConnectionLease {
		const lease = this.#children.get(lifecycleIdentity);
		if (!lease || !connection || !this.#connections.get(connection)?.has(lease))
			throw new Error("Child is not owned by this parent connection.");
		lease.assertCurrent(connection);
		return lease;
	}
}
