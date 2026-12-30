import * as crypto from "node:crypto";

import type { ParsedIrcMessage } from "./utils/irc-message";

export const IRC_OBSERVATION_LEDGER_MAX_RECORDS = 10_000;
export const IRC_OBSERVATION_LEDGER_MAX_RETAINED_UTF8_BYTES = 16 * 1024 * 1024;
export const IRC_OBSERVATION_LEDGER_MAX_SEEN_IDENTITIES = 100_000;

export const __ircLedgerPerfCounters = {
	enabled: false,
	epochAdvances: 0,
	snapshot() {
		return { epochAdvances: this.epochAdvances };
	},
	enable(): void {
		this.enabled = true;
	},
	disable(): void {
		this.enabled = false;
	},
	reset(): void {
		this.epochAdvances = 0;
	},
};

export type IrcObservationRecord = Readonly<
	ParsedIrcMessage & {
		observedAt: number;
		sequence: number;
		retainedUtf8Bytes: number;
		/** Entry id of the session leaf at observation time; undefined if session was empty. */
		anchorEntryId?: string;
	}
>;

function measureRetainedUtf8Bytes(message: ParsedIrcMessage): number {
	let bytes = 4;
	for (const value of [
		message.observationId,
		message.from,
		message.to,
		message.text,
		message.kind,
		message.toolCallId ?? "",
	]) {
		bytes += Buffer.byteLength(value, "utf8");
		if (bytes > IRC_OBSERVATION_LEDGER_MAX_RETAINED_UTF8_BYTES) return bytes;
	}
	return bytes;
}

function tombstoneIdentity(observationId: string): string {
	const hash = crypto.createHash("sha256");
	hash.update("gjc:irc:observation-id:utf16le:v1\0");
	for (let offset = 0; offset < observationId.length; offset += 4_096) {
		hash.update(Buffer.from(observationId.slice(offset, offset + 4_096), "utf16le"));
	}
	return hash.digest("hex");
}

/** Runtime-only IRC observations. This intentionally has no persistence layer. */
export class IrcObservationLedger {
	#records = new Map<string, IrcObservationRecord>();
	#unread = new Set<string>();

	get unreadCount(): number {
		return this.#unread.size;
	}

	markPresented(observationId: string): void {
		this.#unread.delete(observationId);
	}
	#retainedUtf8Bytes = 0;
	#nextSequence = 0;
	#seenObservationIdentities = new Set<string>();
	#identityCapacityExhausted = false;
	#retiredSessionIdentities = new Set<string>();
	#evictedObservationIds = new Set<string>();
	#mutationEpoch = 0;

	get mutationEpoch(): number {
		return this.#mutationEpoch;
	}

	#advanceMutationEpoch(): void {
		this.#mutationEpoch++;
		if (__ircLedgerPerfCounters.enabled) __ircLedgerPerfCounters.epochAdvances++;
	}

	#rememberObservationIdentity(observationId: string): boolean {
		const identity = tombstoneIdentity(observationId);
		if (
			this.#seenObservationIdentities.has(identity) ||
			this.#retiredSessionIdentities.has(identity) ||
			this.#identityCapacityExhausted
		)
			return false;
		if (this.#seenObservationIdentities.size >= IRC_OBSERVATION_LEDGER_MAX_SEEN_IDENTITIES) {
			this.#identityCapacityExhausted = true;
			return false;
		}
		this.#seenObservationIdentities.add(identity);
		return true;
	}

	#retireCurrentSessionIdentities(): void {
		for (const identity of this.#seenObservationIdentities) {
			this.#retiredSessionIdentities.delete(identity);
			this.#retiredSessionIdentities.add(identity);
			while (this.#retiredSessionIdentities.size > IRC_OBSERVATION_LEDGER_MAX_SEEN_IDENTITIES) {
				const oldest = this.#retiredSessionIdentities.values().next().value;
				if (oldest === undefined) break;
				this.#retiredSessionIdentities.delete(oldest);
			}
		}
	}

	#evict(observationId: string): void {
		const record = this.#records.get(observationId);
		if (!record) return;
		this.#records.delete(observationId);
		this.#unread.delete(observationId);
		this.#retainedUtf8Bytes -= record.retainedUtf8Bytes;
		this.#evictedObservationIds.add(observationId);
	}

	#enforceBounds(): void {
		while (
			this.#records.size > IRC_OBSERVATION_LEDGER_MAX_RECORDS ||
			this.#retainedUtf8Bytes > IRC_OBSERVATION_LEDGER_MAX_RETAINED_UTF8_BYTES
		) {
			const oldestObservationId = this.#records.keys().next().value;
			if (oldestObservationId === undefined) return;
			this.#evict(oldestObservationId);
		}
	}

	observe(message: ParsedIrcMessage, anchorEntryId?: string): IrcObservationRecord | undefined {
		const existing = this.#records.get(message.observationId);
		if (existing) return existing;
		const estimatedBytes = measureRetainedUtf8Bytes(message);
		if (estimatedBytes > IRC_OBSERVATION_LEDGER_MAX_RETAINED_UTF8_BYTES) return undefined;
		if (!this.#rememberObservationIdentity(message.observationId)) return undefined;

		const observedAt = Date.now();
		const record: IrcObservationRecord = Object.freeze({
			...message,
			observedAt,
			sequence: this.#nextSequence++,
			retainedUtf8Bytes: estimatedBytes,
			...(anchorEntryId !== undefined ? { anchorEntryId } : {}),
		});
		this.#records.set(record.observationId, record);
		this.#unread.add(record.observationId);
		this.#retainedUtf8Bytes += estimatedBytes;
		this.#enforceBounds();
		this.#advanceMutationEpoch();
		return this.#records.get(record.observationId);
	}

	getRecord(observationId: string): IrcObservationRecord | undefined {
		return this.#records.get(observationId);
	}

	getHistoryRecords(): readonly IrcObservationRecord[] {
		return [...this.#records.values()];
	}

	/** Returns and clears IDs whose retained payload was released. */
	drainEvictedObservationIds(): readonly string[] {
		const observationIds = [...this.#evictedObservationIds];
		this.#evictedObservationIds.clear();
		return observationIds;
	}

	reset(options?: { retireCurrentSessionIdentities?: boolean }): void {
		const retainedRecordsChanged = this.#records.size > 0;
		if (options?.retireCurrentSessionIdentities) this.#retireCurrentSessionIdentities();
		else this.#retiredSessionIdentities.clear();
		if (retainedRecordsChanged) {
			for (const observationId of this.#records.keys()) {
				this.#evictedObservationIds.add(observationId);
			}
			this.#records.clear();
			this.#unread.clear();
			this.#retainedUtf8Bytes = 0;
		}
		this.#nextSequence = 0;
		this.#seenObservationIdentities.clear();
		this.#identityCapacityExhausted = false;
		if (retainedRecordsChanged) this.#advanceMutationEpoch();
	}
}
