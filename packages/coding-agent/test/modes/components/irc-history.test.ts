import { afterEach, describe, expect, it } from "bun:test";
import {
	__ircHistoryPerfCounters,
	getIrcHistorySemanticProjection,
	getIrcHistorySemanticToken,
	IRC_HISTORY_MAX_RENDER_ROWS,
} from "@gajae-code/coding-agent/modes/components/irc-history";
import {
	IRC_OBSERVATION_LEDGER_MAX_RETAINED_UTF8_BYTES,
	IrcObservationLedger,
} from "@gajae-code/coding-agent/modes/irc-observation-ledger";
import { visibleWidth } from "@gajae-code/tui";

const timestamp = Date.parse("2026-01-02T03:04:05.000Z");

function localTime(value: number): string {
	const date = new Date(value);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function addRecord(ledger: IrcObservationLedger, text: string, observationId = text): void {
	ledger.observe({ observationId, kind: "incoming", from: "alice", to: "bob", text, timestamp });
}

function projectText(ledger: IrcObservationLedger, width = 80): string[] {
	return getIrcHistorySemanticProjection(ledger, width).lines.map(line => line.text);
}

afterEach(() => {
	__ircHistoryPerfCounters.disable();
	__ircHistoryPerfCounters.reset();
});

describe("IrcObservationLedger history contracts", () => {
	it("does not consume an identity when its payload is rejected", () => {
		const ledger = new IrcObservationLedger();
		const observationId = "rejected-then-accepted";
		expect(
			ledger.observe({
				observationId,
				kind: "incoming",
				from: "alice",
				to: "bob",
				text: "x".repeat(IRC_OBSERVATION_LEDGER_MAX_RETAINED_UTF8_BYTES),
				timestamp: 1,
			}),
		).toBeUndefined();
		addRecord(ledger, "accepted", observationId);
		expect(projectText(ledger)).toContain("  accepted");
	});

	it("reset releases deduplication state without changing an empty projection epoch", () => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, "first", "reset-identity");
		ledger.reset();
		const emptyEpoch = ledger.mutationEpoch;
		ledger.reset();
		expect(ledger.mutationEpoch).toBe(emptyEpoch);
		addRecord(ledger, "second", "reset-identity");
		expect(projectText(ledger)).toContain("  second");
	});
});

describe("IRC history semantic projection", () => {
	it("preserves ordered message metadata, indented bodies, and blank separators", () => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, "first line\nsecond line", "first");
		addRecord(ledger, "latest IRC line", "latest");
		const projection = getIrcHistorySemanticProjection(ledger, 80);
		expect(projection.lines).toEqual([
			{
				kind: "header",
				observationId: "first",
				text: `alice → bob · ${localTime(timestamp)}`,
				sender: "alice",
				recipient: "bob",
				time: localTime(timestamp),
			},
			{ kind: "body", observationId: "first", text: "  first line" },
			{ kind: "body", observationId: "first", text: "  second line" },
			{ kind: "blank", text: "" },
			{
				kind: "header",
				observationId: "latest",
				text: `alice → bob · ${localTime(timestamp)}`,
				sender: "alice",
				recipient: "bob",
				time: localTime(timestamp),
			},
			{ kind: "body", observationId: "latest", text: "  latest IRC line" },
		]);
	});

	it.each([0, -1])("does not visit records for nonpositive width %s", width => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, "message");
		__ircHistoryPerfCounters.enable();
		expect(getIrcHistorySemanticProjection(ledger, width)).toEqual({ token: "", lines: [] });
		expect(__ircHistoryPerfCounters.recordsVisited).toBe(0);
	});

	it("wraps CJK and graphemes without splitting their boundaries", () => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, "안녕하세요 👩🏽‍💻 e\u0301 ".repeat(20));
		const bodies = getIrcHistorySemanticProjection(ledger, 30).lines.filter(line => line.kind === "body");
		expect(bodies.length).toBeGreaterThan(1);
		for (const line of bodies) {
			expect(visibleWidth(line.text)).toBeLessThanOrEqual(30);
			expect(line.text).not.toMatch(/^\s*[\u0300-\u036f\u200d]|\u200d\s*$/u);
		}
		expect(bodies.map(line => line.text).join("\n")).toContain("👩🏽‍💻");
	});

	it("projects complete ordinary bodies below the render budget", () => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, Array.from({ length: 80 }, (_, index) => `line ${index}`).join("\n"));
		const lines = projectText(ledger);
		expect(lines.slice(1)).toEqual(Array.from({ length: 80 }, (_, index) => `  line ${index}`));
	});

	it("bounds materialized rows and source bytes for a near-budget retained body", () => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, "x".repeat(15 * 1_024 * 1_024), "near-budget");
		expect(ledger.getHistoryRecords()).toHaveLength(1);
		__ircHistoryPerfCounters.enable();
		const lines = projectText(ledger);
		expect(lines.length).toBeLessThanOrEqual(IRC_HISTORY_MAX_RENDER_ROWS);
		expect(lines).toContain("  … message elided …");
		expect(__ircHistoryPerfCounters.sourceBytes).toBeLessThanOrEqual(64 * 1_024);
	});

	it.each(["from", "to"] as const)("bounds a near-budget %s identity before formatting", field => {
		const ledger = new IrcObservationLedger();
		ledger.observe({
			observationId: `large-${field}`,
			kind: "incoming",
			from: field === "from" ? "a".repeat(15 * 1_024 * 1_024) : "alice",
			to: field === "to" ? "b".repeat(15 * 1_024 * 1_024) : "bob",
			text: "",
			timestamp: 1,
		});
		expect(ledger.getHistoryRecords()).toHaveLength(1);
		const lines = projectText(ledger);
		expect(lines.length).toBeLessThanOrEqual(IRC_HISTORY_MAX_RENDER_ROWS);
		expect(lines[0]).toContain("…");
		expect(lines[0].length).toBeLessThan(1_024);
	});

	it("clips UTF-8 source only at complete grapheme boundaries", () => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, "e\u0301👩🏽‍💻界".repeat(20_000), "unicode-near-budget");
		const lines = projectText(ledger, 30);
		expect(lines).toContain("  … message elided …");
		expect(lines.join("\n")).not.toContain("�");
		for (const line of lines) {
			expect(line).not.toMatch(/^\s*[\u0300-\u036f\u200d]|\u200d$/u);
		}
	});

	it("projects a deterministic newest-record tail at the retained record-count boundary", () => {
		const ledger = new IrcObservationLedger();
		for (let index = 0; index < 10_000; index++) addRecord(ledger, `message-${index}`, `record-${index}`);
		expect(ledger.getHistoryRecords()).toHaveLength(10_000);
		const lines = projectText(ledger);
		expect(lines.length).toBeLessThanOrEqual(IRC_HISTORY_MAX_RENDER_ROWS);
		expect(lines[0]).toBe("… older IRC messages elided …");
		expect(lines.at(-1)).toBe("  message-9999");
		expect(lines).not.toContain("  message-0");
	});

	it("replaces tabs in labels and bodies before wrapping", () => {
		const ledger = new IrcObservationLedger();
		ledger.observe({
			observationId: "tabs",
			kind: "incoming",
			from: "ali\tce",
			to: "bo\tb",
			text: "message\twith tabs",
			timestamp,
		});
		const lines = projectText(ledger);
		expect(lines.join("\n")).not.toContain("\t");
		expect(lines.join("\n")).toContain("with tabs");
	});

	it("memoizes unchanged projections without revisiting or wrapping records", () => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, "memoized message");
		__ircHistoryPerfCounters.enable();
		const first = getIrcHistorySemanticProjection(ledger, 80);
		const before = __ircHistoryPerfCounters.snapshot();
		expect(getIrcHistorySemanticProjection(ledger, 80)).toBe(first);
		expect(__ircHistoryPerfCounters.snapshot()).toEqual({
			...before,
			projectionMemoHits: before.projectionMemoHits + 1,
		});
	});

	it("reprojects after width changes, ledger mutation, and reset", () => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, "a long message that wraps at narrow widths", "first");
		const wide = getIrcHistorySemanticProjection(ledger, 80);
		const narrow = getIrcHistorySemanticProjection(ledger, 12);
		expect(narrow.lines.length).toBeGreaterThan(wide.lines.length);
		expect(narrow.token).not.toBe(wide.token);
		addRecord(ledger, "second entry", "second");
		expect(projectText(ledger)).toContain("  second entry");
		ledger.reset();
		expect(projectText(ledger)).toEqual([]);
		addRecord(ledger, "replacement", "first");
		expect(projectText(ledger)).toContain("  replacement");
		expect(getIrcHistorySemanticToken(ledger, 80)).not.toBe(wide.token);
	});

	it("hashes display semantics compactly rather than observation identities", () => {
		const ledger = new IrcObservationLedger();
		addRecord(ledger, "visible token", "visible");
		const initial = getIrcHistorySemanticToken(ledger, 80);
		expect(initial).toMatch(/^[a-f0-9]{64}$/);
		addRecord(ledger, "ignored duplicate", "visible");
		expect(getIrcHistorySemanticToken(ledger, 80)).toBe(initial);
		const equivalent = new IrcObservationLedger();
		addRecord(equivalent, "visible token", "different identity");
		expect(getIrcHistorySemanticToken(equivalent, 80)).toBe(initial);
		addRecord(ledger, "changed token", "changed");
		expect(getIrcHistorySemanticToken(ledger, 80)).not.toBe(initial);
	});
});
