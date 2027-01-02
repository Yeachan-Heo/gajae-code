import * as fs from "node:fs";
import * as timers from "node:timers/promises";
import { canonicalDeviceId, canonicalFileId } from "../../sdk/session-readonly/inspection";
import { observedArtifactId } from "../artifact-filename";
import { MAX_ARTIFACT_CLAIM_BYTES, parseArtifactClaimBytes } from "./artifact-lookup";
import { isArtifactNamespaceMarker } from "./legacy-artifact-gc-fence";
import { type ManagedSessionDescendantStore, managedStoragePlatform } from "./managed-session-storage";

const BATCH_SIZE = 64;
const CLAIM = 1;
const PAYLOAD = 2;

export interface ArtifactIdInventory {
	distinctIdCount: number;
	claimCount: number;
	payloadCount: number;
	missingClaimCount: number;
	missingPayloadCount: number;
	/** One past the highest surviving ID, or zero. Never a safe counter seed. */
	observedNextIdLowerBound: bigint;
}

function checkDirectory(store: ManagedSessionDescendantStore, initial?: fs.BigIntStats): fs.BigIntStats {
	store.verifyRootSecurity();
	const stat = fs.lstatSync(store.dir, { bigint: true });
	const root = store.subtreeRootAuthority;
	if (
		!stat.isDirectory() ||
		canonicalDeviceId(stat.dev, managedStoragePlatform()) !== root.dev ||
		canonicalFileId(stat.ino) !== root.ino ||
		(initial &&
			(stat.dev !== initial.dev ||
				stat.ino !== initial.ino ||
				stat.ctimeNs !== initial.ctimeNs ||
				stat.mtimeNs !== initial.mtimeNs))
	) {
		throw new Error("artifact_inventory_changed");
	}
	return stat;
}

// Replacement receipts belong to the bound directory, not necessarily to a
// named transcript. Never open or reconcile one during read-only inspection.
async function scanLegacyDirectory(
	store: ManagedSessionDescendantStore,
	signal?: AbortSignal,
	visit?: (name: string) => void,
): Promise<() => void> {
	signal?.throwIfAborted();
	const initial = checkDirectory(store);
	const recheck = () => {
		checkDirectory(store, initial);
		signal?.throwIfAborted();
	};
	let batch = 0;
	const directory = fs.opendirSync(store.dir);
	try {
		for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
			signal?.throwIfAborted();
			const name = entry.name;
			// A lossy directory decode could otherwise redirect validation to a different leaf.
			if (name.includes("�") || !name.isWellFormed()) throw new Error("artifact_inventory_invalid_name");
			if (
				name.startsWith(".gjc-replace-cleanup-") ||
				name.startsWith(".gjc-replace-receipt-pending-") ||
				name.startsWith(".gjc-replace-receipt-prepared-") ||
				// Staging prepends a dot. Older pending basenames already contained a UUID.
				name.startsWith("..gjc-replace-receipt-pending-") ||
				name.startsWith("..gjc-replace-receipt-pending.") ||
				name.startsWith("..gjc-replace-cleanup-")
			)
				throw new Error("artifact_replacement_receipt_present");
			visit?.(name);
			if (++batch === BATCH_SIZE) {
				batch = 0;
				await timers.setImmediate();
				recheck();
			}
		}
	} finally {
		directory.closeSync();
	}
	return recheck;
}

/** Keep the shared transcript directory pinned across both offline inventories. */
export function inspectLegacyReceiptScope(
	store: ManagedSessionDescendantStore,
	signal?: AbortSignal,
): Promise<() => void> {
	return scanLegacyDirectory(store, signal);
}

/**
 * Offline diagnostic only: stop all writers and GC first. Directory checks cannot
 * detect later in-place leaf changes or recover evidence removed by earlier GC.
 * Streams direct names, retaining O(distinct IDs) pairing state and no file contents.
 */
export async function inventoryArtifactIds(
	store: ManagedSessionDescendantStore,
	signal?: AbortSignal,
): Promise<ArtifactIdInventory> {
	const seen = new Map<number, number>();
	const claimPayloadNames = new Map<number, string>();
	const payloadNames = new Map<number, string>();
	let maxId = -1;
	let claimCount = 0;
	let payloadCount = 0;
	const recheck = await scanLegacyDirectory(store, signal, name => {
		if (isArtifactNamespaceMarker(name)) throw new Error("artifact_namespace_present");
		const claim = name.startsWith(".artifact-id-");
		const id = observedArtifactId(name);
		if (id < 0) {
			if (claim || name === ".artifact-id" || /^\d+$|^[+-]\d+(?:\.|$)/.test(name)) {
				throw new Error("invalid_artifact_id");
			}
		} else {
			if (claim ? name !== `.artifact-id-${id}` : !name.startsWith(`${id}.`)) {
				throw new Error("invalid_artifact_id");
			}
			const kind = claim ? CLAIM : PAYLOAD;
			const previous = seen.get(id) ?? 0;
			if (previous & kind) throw new Error("artifact_inventory_duplicate");
			const descriptor = store.captureArtifactDescriptor(name);
			if (descriptor?.nlink !== 1n) throw new Error("artifact_inventory_changed");
			if (claim) {
				if (descriptor.size !== 0) {
					let snapshot: { bytes: Uint8Array } | null;
					try {
						snapshot = store.readExpectedBounded(name, MAX_ARTIFACT_CLAIM_BYTES);
					} catch (error) {
						if (error instanceof Error && error.message === "artifact_capacity_exceeded")
							throw new Error("artifact_inventory_invalid_claim");
						throw error;
					}
					if (!snapshot || snapshot.bytes.byteLength !== descriptor.size)
						throw new Error("artifact_inventory_changed");
					const parsed = parseArtifactClaimBytes(snapshot.bytes, String(id));
					if (parsed.kind !== "named") throw new Error("artifact_inventory_invalid_claim");
					const payloadName = payloadNames.get(id);
					if (payloadName !== undefined && payloadName !== parsed.filename)
						throw new Error("artifact_inventory_invalid_claim");
					claimPayloadNames.set(id, parsed.filename);
				}
			} else {
				const claimPayloadName = claimPayloadNames.get(id);
				if (claimPayloadName !== undefined && claimPayloadName !== name)
					throw new Error("artifact_inventory_invalid_claim");
				payloadNames.set(id, name);
			}
			seen.set(id, previous | kind);
			maxId = Math.max(maxId, id);
			if (claim) claimCount++;
			else payloadCount++;
		}
	});
	recheck();
	return {
		distinctIdCount: seen.size,
		claimCount,
		payloadCount,
		missingClaimCount: seen.size - claimCount,
		missingPayloadCount: seen.size - payloadCount,
		observedNextIdLowerBound: BigInt(maxId) + 1n,
	};
}
