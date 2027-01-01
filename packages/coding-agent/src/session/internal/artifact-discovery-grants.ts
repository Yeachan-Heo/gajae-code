import type { AcceptedArtifactSearchScope } from "./accepted-artifact-search";

// Grant and delivery state only. Tool descriptions and result wrappers read it,
// so this module must not import the binding side (secrets, settings, sessions).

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

/** True once a session object was reserved or bound, including after revocation. */
export function isArtifactDiscoveryReserved(session: object): boolean {
	return grants.has(session);
}

/** `null` reserves a session object or marks its grant revoked. */
export function setArtifactDiscoveryGrant(session: object, grant: DiscoveryGrant | null): void {
	grants.set(session, grant);
}

export function artifactDiscoveryFor(session: object): DiscoveryGrant | undefined {
	return grants.get(session) ?? undefined;
}

export function guardDiscoveryDelivery(result: object, check: () => boolean): void {
	deliveries.set(result, check);
}

export function takeDiscoveryDeliveryCheck(result: object): (() => boolean) | undefined {
	const check = deliveries.get(result);
	if (check) deliveries.delete(result);
	return check;
}
