import type { AcceptedArtifactSearchScope } from "./accepted-artifact-search";

export interface DiscoveryGrant {
	readonly scope: AcceptedArtifactSearchScope;
	readonly signal: AbortSignal;
}

// Never copy a grant into a child, a cloned ToolSession or another session
// with the same transcript. A revoked session object cannot be rebound.
const grants = new WeakMap<object, DiscoveryGrant | null>();

// Keep lease callbacks out of serialized results. The output wrapper can await
// after SearchTool returns; it must check the same grant at that boundary.
const deliveries = new WeakMap<object, () => boolean>();

const revokers = new WeakMap<object, () => void>();
// Effective configured-policy fingerprint for a bound grant. Any later policy
// change invalidates the grant instead of silently dropping redaction entries.
const policies = new WeakMap<object, string>();

export function guardDiscoveryDelivery(result: object, check: () => boolean): void {
	deliveries.set(result, check);
}

export function takeDiscoveryDeliveryCheck(result: object): (() => boolean) | undefined {
	const check = deliveries.get(result);
	if (check) deliveries.delete(result);
	return check;
}

export function artifactDiscoveryFor(session: object): DiscoveryGrant | undefined {
	return grants.get(session) ?? undefined;
}

export function revokeArtifactDiscovery(session: object): void {
	revokers.get(session)?.();
}

/** Reserve the session object as a null grant before any host callback runs. */
export function reserveDiscoveryGrant(session: object): boolean {
	if (grants.has(session)) return false;
	grants.set(session, null);
	return true;
}

/** Bind an activated grant together with its revoker and policy fingerprint. */
export function activateDiscoveryGrant(
	session: object,
	grant: DiscoveryGrant,
	revoke: () => void,
	policy: string,
): void {
	grants.set(session, grant);
	revokers.set(session, revoke);
	policies.set(session, policy);
}

/** Clear grant state while keeping the session reserved against rebinding. */
export function clearDiscoveryGrant(session: object): void {
	grants.set(session, null);
	revokers.delete(session);
	policies.delete(session);
}

export function discoveryPolicyFor(session: object): string | undefined {
	return policies.get(session);
}
