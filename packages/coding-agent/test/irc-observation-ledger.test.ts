import { describe, expect, it } from "bun:test";
import {
	IRC_OBSERVATION_LEDGER_MAX_RECORDS,
	IRC_OBSERVATION_LEDGER_MAX_RETAINED_UTF8_BYTES,
	IRC_OBSERVATION_LEDGER_MAX_SEEN_IDENTITIES,
	IrcObservationLedger,
} from "../src/modes/irc-observation-ledger";
import type { ParsedIrcMessage } from "../src/modes/utils/irc-message";

function message(observationId: string, text = "hello"): ParsedIrcMessage {
	return { observationId, from: "peer", to: "you", kind: "incoming", text, timestamp: 1 };
}

describe("IrcObservationLedger persistent history", () => {
	it("deduplicates identities while retaining order, anchors, and unread state", () => {
		const ledger = new IrcObservationLedger();
		const first = ledger.observe(message("first"), "branch-a");
		ledger.markPresented("first");
		expect(ledger.observe(message("first", "changed"), "branch-b")).toBe(first);
		const second = ledger.observe(message("second"), "branch-b");
		expect(ledger.getHistoryRecords()).toEqual([first!, second!]);
		expect(first).toMatchObject({ anchorEntryId: "branch-a", text: "hello", sequence: 0 });
		expect(second).toMatchObject({ anchorEntryId: "branch-b", sequence: 1 });
		expect(ledger.unreadCount).toBe(1);
		expect(ledger.mutationEpoch).toBe(2);
	});

	it("evicts oldest records and unread entries but retains dedup tombstones", () => {
		const ledger = new IrcObservationLedger();
		for (let index = 0; index <= IRC_OBSERVATION_LEDGER_MAX_RECORDS; index++) ledger.observe(message(`${index}`));
		expect(ledger.getRecord("0")).toBeUndefined();
		expect(ledger.observe(message("0"))).toBeUndefined();
		expect(ledger.getHistoryRecords()).toHaveLength(IRC_OBSERVATION_LEDGER_MAX_RECORDS);
		expect(ledger.unreadCount).toBe(IRC_OBSERVATION_LEDGER_MAX_RECORDS);
		expect(ledger.drainEvictedObservationIds()).toEqual(["0"]);
		expect(ledger.drainEvictedObservationIds()).toEqual([]);
	});

	it("bounds retained UTF-8 payloads and rejects oversized observations without poisoning identity", () => {
		const ledger = new IrcObservationLedger();
		const text = "한".repeat(Math.floor(IRC_OBSERVATION_LEDGER_MAX_RETAINED_UTF8_BYTES / 6));
		ledger.observe(message("first", text));
		ledger.observe(message("second", text));
		expect(ledger.getRecord("first")).toBeUndefined();
		expect(ledger.getRecord("second")).toBeDefined();
		expect(ledger.observe(message("oversized", text.repeat(3)))).toBeUndefined();
		expect(ledger.observe(message("oversized"))).toBeDefined();
	});

	it("resets history and unread while optionally retiring prior-session identities", () => {
		const ledger = new IrcObservationLedger();
		ledger.observe(message("old"));
		ledger.reset({ retireCurrentSessionIdentities: true });
		expect(ledger.getHistoryRecords()).toEqual([]);
		expect(ledger.unreadCount).toBe(0);
		expect(ledger.drainEvictedObservationIds()).toEqual(["old"]);
		expect(ledger.observe(message("old"))).toBeUndefined();
		expect(ledger.observe(message("new"))?.sequence).toBe(0);
		ledger.reset();
		expect(ledger.observe(message("old"))).toBeDefined();
	});

	it("fails closed at the dedup bound until reset", () => {
		const ledger = new IrcObservationLedger();
		for (let index = 0; index < IRC_OBSERVATION_LEDGER_MAX_SEEN_IDENTITIES; index++)
			ledger.observe(message(`${index}`));
		expect(ledger.observe(message("overflow"))).toBeUndefined();
		expect(ledger.observe(message("another"))).toBeUndefined();
		ledger.reset();
		expect(ledger.observe(message("overflow"))).toBeDefined();
	});
});
