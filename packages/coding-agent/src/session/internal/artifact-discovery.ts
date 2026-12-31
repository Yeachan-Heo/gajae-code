import { createHash } from "node:crypto";
import * as path from "node:path";
import { type SecretEntry, secretEntryKey } from "../../secrets";
import { loadOutboundSecretSnapshot } from "../../spotlight/config";
import type { ToolSession } from "../../tools";
import type { AcceptedArtifactSearchScope } from "./accepted-artifact-search";

interface DiscoveryGrant {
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

function policyFingerprint(entries: readonly SecretEntry[]): string {
	const seen = new Set<string>();
	for (const entry of entries) seen.add(secretEntryKey(entry));
	return createHash("sha256")
		.update(JSON.stringify([...seen].sort()))
		.digest("hex");
}

export function retainDiscoverySecretPolicy(session: object, secretEntries: readonly SecretEntry[]): void {
	if (!grants.get(session)) throw new Error("Session artifact discovery is unavailable");
	const current = policies.get(session);
	if (current === undefined || current !== policyFingerprint(secretEntries)) {
		revokers.get(session)?.();
		throw new Error("Session artifact discovery is unavailable");
	}
}

export function revokeArtifactDiscovery(session: object): void {
	revokers.get(session)?.();
}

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

/** Trusted offline hosts only. Bind before createTools. Exclude writers and GC
 * through final delivery, including cancellation. No session path discovery. */
export async function bindArtifactDiscovery(
	session: ToolSession,
	input: AcceptedArtifactSearchScope,
): Promise<() => void> {
	const refuse = () => new Error("Session artifact discovery is unavailable");
	if (grants.has(session)) throw refuse();
	// Reserve the object before consulting any host callbacks, including getters.
	grants.set(session, null);
	const epoch = session.getSessionIdentityGeneration?.();
	const cwd = session.cwd;
	const source = input.target;
	const target: AcceptedArtifactSearchScope["target"] =
		"owner" in source
			? {
					owner: Object.freeze({ ...source.owner }),
					transcripts: source.transcripts,
					name: source.name,
					transcriptId: source.transcriptId,
				}
			: { ...source };
	const transcript = path.join(target.transcripts.dir, target.name);
	const current = input.isCurrent;
	const controller = new AbortController();
	const revoke = () => {
		grants.set(session, null);
		revokers.delete(session);
		policies.delete(session);
		controller.abort();
	};
	const isCurrent = () => {
		try {
			if (
				!controller.signal.aborted &&
				current() === true &&
				process.platform === "linux" &&
				session.filesystemRoot === undefined &&
				!session.credentialBoundary &&
				(session.taskDepth ?? 0) === 0 &&
				!session.getArtifactManager?.() &&
				session.cwd === cwd &&
				session.getSessionId?.() === target.transcriptId &&
				session.getSessionFile() === transcript &&
				Number.isSafeInteger(epoch) &&
				session.getSessionIdentityGeneration?.() === epoch &&
				!controller.signal.aborted
			)
				return true;
		} catch {
			// A failed host check is also a terminal lease loss.
		}
		revoke();
		return false;
	};
	const { approvedIds, plainSecrets } = input;
	if (
		!Array.isArray(approvedIds) ||
		!Array.isArray(plainSecrets) ||
		approvedIds.length > 64 ||
		plainSecrets.length > 256
	)
		throw refuse();
	const scope = Object.freeze({
		target: Object.freeze(target),
		transaction: Object.freeze({ ...input.transaction }),
		approvedIds: Object.freeze(approvedIds.slice()),
		plainSecrets: Object.freeze(plainSecrets.slice()),
		isCurrent,
	});
	if (!isCurrent()) throw refuse();
	// Establish the configured-secret baseline before the grant exists, so a
	// policy removal between bind and the first search is still a lease change.
	let baseline: string;
	try {
		const snapshot = await loadOutboundSecretSnapshot(session.settings);
		baseline = policyFingerprint(snapshot?.entries ?? []);
	} catch {
		throw refuse();
	}
	if (!isCurrent()) throw refuse();
	grants.set(session, Object.freeze({ scope, signal: controller.signal }));
	revokers.set(session, revoke);
	policies.set(session, baseline);
	return revoke;
}
