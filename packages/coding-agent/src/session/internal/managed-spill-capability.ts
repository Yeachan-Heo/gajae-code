import type { SessionDerivedSpillJournal } from "../session-storage";

/** Internal capability proving a tombstone-parsed spill journal may be reissued for cleanup. */
export interface ManagedSpillJournalCleanupCapability {
	readonly transcriptPath: string;
	readonly journal: SessionDerivedSpillJournal;
}

const issuedCapabilities = new WeakSet<object>();

/** Create an internal-only capability after tombstone journal validation. */
export function issueManagedSpillJournalCleanupCapability(
	transcriptPath: string,
	journal: SessionDerivedSpillJournal,
): ManagedSpillJournalCleanupCapability {
	const capability = Object.freeze({ transcriptPath, journal });
	issuedCapabilities.add(capability);
	return capability;
}

/** Consume an internal-only capability; never accept raw journals from callers. */
export function consumeManagedSpillJournalCleanupCapability(capability: unknown): ManagedSpillJournalCleanupCapability {
	if (!capability || typeof capability !== "object" || !issuedCapabilities.has(capability))
		throw new Error("durability_failed");
	issuedCapabilities.delete(capability);
	return capability as ManagedSpillJournalCleanupCapability;
}
