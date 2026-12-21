import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import {
	IRC_OBSERVATION_LEDGER_MAX_RECORDS,
	IrcObservationLedger,
} from "@gajae-code/coding-agent/modes/irc-observation-ledger";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { UiHelpers } from "@gajae-code/coding-agent/modes/utils/ui-helpers";
import type { SessionContext } from "@gajae-code/coding-agent/session/session-manager";
import { Container } from "@gajae-code/tui";

beforeAll(() => initTheme());
afterEach(() => vi.useRealTimers());

function makeContext(branchEntryIds: string[] = []) {
	const chatContainer = new Container();
	const ledger = new IrcObservationLedger();
	const mockSessionManager = {
		getBranch: () => branchEntryIds.map(id => ({ id }) as any),
	};
	const ctx = {
		chatContainer,
		pendingTools: new Map(),
		ircLedger: ledger,
		ui: { requestRender: vi.fn() },
		session: {},
		sessionManager: mockSessionManager,
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	ctx.removeRenderedIrcInlineComponents = observationId => helpers.removeRenderedIrcInlineComponents(observationId);
	ctx.resetRenderedIrcInlineComponents = () => helpers.resetRenderedIrcInlineComponents();
	ctx.addMessageToChat = message => helpers.addMessageToChat(message);
	ctx.getUserMessageText = message => helpers.getUserMessageText(message);
	return { ctx, ledger, helpers, chatContainer, mockSessionManager };
}

const emptyContext = { messages: [] } as unknown as SessionContext;

const incoming = {
	observationId: "inline",
	kind: "incoming" as const,
	from: "peer",
	to: "you",
	text: "first line\nsecond line",
	timestamp: 0,
};

const eligibleArrival = {
	panelVisible: false,
	panelRequestedVisible: false,
	sidebarAvailable: true,
	resolvedToggleKey: "Ctrl+I",
};

it("renders rebuilt IRC observations as one header and one multiline body without consuming the live hint", () => {
	const { helpers, chatContainer } = makeContext();
	const rebuilt = vi.spyOn(helpers, "addRebuiltIrcObservationToChat");
	const live = vi.spyOn(helpers, "addLiveIrcObservationToChat");

	const rebuiltComponents = helpers.addRebuiltIrcObservationToChat(incoming);
	expect(rebuiltComponents).toHaveLength(2);
	expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).not.toContain("opens sidebar");

	chatContainer.clear();
	const liveComponents = helpers.addLiveIrcObservationToChat(incoming, eligibleArrival);
	expect(liveComponents).toHaveLength(2);
	expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("Ctrl+I opens sidebar");
	expect(rebuilt).toHaveBeenCalledTimes(1);
	expect(live).toHaveBeenCalledTimes(1);
});

it("does not consume the hint for visible or unavailable live arrivals", () => {
	const { helpers, chatContainer } = makeContext();
	helpers.addLiveIrcObservationToChat(incoming, { ...eligibleArrival, panelVisible: true });
	helpers.addLiveIrcObservationToChat(
		{ ...incoming, observationId: "unavailable" },
		{
			...eligibleArrival,
			sidebarAvailable: false,
		},
	);
	chatContainer.clear();

	helpers.addLiveIrcObservationToChat({ ...incoming, observationId: "eligible" }, eligibleArrival);
	expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("Ctrl+I opens sidebar");
});

it("suppresses the sidebar hint for an unbound toggle without consuming a later eligible hint", () => {
	const { helpers, chatContainer } = makeContext();
	helpers.addLiveIrcObservationToChat(incoming, { ...eligibleArrival, resolvedToggleKey: null });
	expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).not.toContain("opens sidebar");

	chatContainer.clear();
	helpers.addLiveIrcObservationToChat(
		{ ...incoming, observationId: "empty" },
		{ ...eligibleArrival, resolvedToggleKey: "" },
	);
	expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).not.toContain("opens sidebar");

	chatContainer.clear();
	helpers.addLiveIrcObservationToChat({ ...incoming, observationId: "bound" }, eligibleArrival);
	expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("Ctrl+I opens sidebar");
});

it("uses the rebuild-only API for ledger projection", () => {
	const { ledger, helpers } = makeContext();
	ledger.observe(incoming, false);
	const rebuilt = vi.spyOn(helpers, "addRebuiltIrcObservationToChat");
	const live = vi.spyOn(helpers, "addLiveIrcObservationToChat");

	helpers.renderSessionContext(emptyContext);

	expect(rebuilt).toHaveBeenCalledWith(expect.objectContaining({ observationId: "inline" }));
	expect(live).not.toHaveBeenCalled();
});

describe("IRC rebuild projection", () => {
	it("keeps the remaining absolute TTL when a rebuild reconciles its timer", () => {
		vi.useFakeTimers({ now: 0 });
		const { ctx, ledger, helpers, chatContainer } = makeContext();
		ledger.observe(
			{ observationId: "ephemeral", kind: "incoming", from: "peer", to: "you", text: "hello", timestamp: 0 },
			true,
		);
		vi.advanceTimersByTime(4_000);
		helpers.renderSessionContext(emptyContext);
		new EventController(ctx).reconcileIrcExpiryTimers(helpers.getRenderedIrcInlineComponents());

		vi.advanceTimersByTime(5_999);
		expect(chatContainer.children).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(chatContainer.children).toHaveLength(0);
	});

	it("omits expired ephemeral records and retains persistent relays through rebuild", () => {
		vi.useFakeTimers({ now: 0 });
		const { ledger, helpers, chatContainer } = makeContext();
		ledger.observe(
			{ observationId: "expired", kind: "incoming", from: "peer", to: "you", text: "old", timestamp: 0 },
			true,
		);
		ledger.observe(
			{ observationId: "relay", kind: "relay", from: "one", to: "two", text: "visible", timestamp: 0 },
			false,
		);
		vi.advanceTimersByTime(10_000);
		helpers.renderSessionContext({
			messages: [
				{
					role: "custom",
					customType: "irc:incoming",
					content: "old",
					display: true,
					attribution: "agent",
					timestamp: 0,
					details: { observationId: "expired", from: "peer", message: "old" },
				},
			],
		} as unknown as SessionContext);

		expect(helpers.getRenderedIrcInlineComponents().has("expired")).toBe(false);
		expect(helpers.getRenderedIrcInlineComponents().has("relay")).toBe(true);
		expect(chatContainer.children).toHaveLength(2);
	});

	it("does not replay expired transcript-only IRC rows on rebuild", () => {
		vi.useFakeTimers({ now: 0 });
		const { ledger, helpers, chatContainer } = makeContext();
		const messages = Array.from({ length: 3 }, (_, index) => {
			const observationId = `transcript-only-expired-${index}`;
			const text = `expired ${index}`;
			ledger.observe({ observationId, kind: "incoming", from: "peer", to: "you", text, timestamp: index }, true);
			return {
				role: "custom",
				customType: "irc:incoming",
				content: text,
				display: true,
				attribution: "agent",
				timestamp: index,
				details: { observationId, from: "peer", message: text, excludeFromContext: true },
			};
		});
		vi.advanceTimersByTime(10_000);

		helpers.renderSessionContext({ messages } as unknown as SessionContext);

		expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).not.toContain("[IRC]");
		expect(helpers.getRenderedIrcInlineComponents().size).toBe(0);
		expect(ledger.getSidebarRecords()).toHaveLength(3);
	});

	it("re-arms expiry for an alive transcript-only IRC row on rebuild", () => {
		vi.useFakeTimers({ now: 0 });
		const { ctx, ledger, helpers, chatContainer } = makeContext();
		const observationId = "transcript-only-live";
		ledger.observe({ observationId, kind: "incoming", from: "peer", to: "you", text: "live", timestamp: 0 }, true);
		vi.advanceTimersByTime(4_000);
		helpers.renderSessionContext({
			messages: [
				{
					role: "custom",
					customType: "irc:incoming",
					content: "live",
					display: true,
					attribution: "agent",
					timestamp: 0,
					details: { observationId, from: "peer", message: "live", excludeFromContext: true },
				},
			],
		} as unknown as SessionContext);
		expect(chatContainer.children).toHaveLength(2);

		new EventController(ctx).reconcileIrcExpiryTimers(helpers.getRenderedIrcInlineComponents());
		vi.advanceTimersByTime(5_999);
		expect(chatContainer.children).toHaveLength(2);
		vi.advanceTimersByTime(1);
		expect(chatContainer.children).toHaveLength(0);
		expect(ledger.getRecord(observationId)).toBeDefined();
	});

	it("renders cold-resumed transcript-only IRC rows without a runtime ledger record", () => {
		const { helpers, chatContainer } = makeContext();
		helpers.renderSessionContext({
			messages: [
				{
					role: "custom",
					customType: "irc:incoming",
					content: "archived",
					display: true,
					attribution: "agent",
					timestamp: 0,
					details: {
						observationId: "archived",
						from: "peer",
						message: "archived",
						excludeFromContext: true,
					},
				},
			],
		} as unknown as SessionContext);

		expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("archived");
		expect(helpers.getRenderedIrcInlineComponents().size).toBe(0);
	});

	it("does not replay an expired transcript-only IRC row whose runtime record was evicted", () => {
		vi.useFakeTimers({ now: 0 });
		const { ledger, helpers, chatContainer } = makeContext();
		const evictedObservationId = "evicted-0";
		for (let index = 0; index <= IRC_OBSERVATION_LEDGER_MAX_RECORDS; index++) {
			ledger.observe(
				{
					observationId: `evicted-${index}`,
					kind: "incoming",
					from: "peer",
					to: "you",
					text: `row ${index}`,
					timestamp: index,
				},
				true,
			);
		}
		// The bounded ledger released the oldest record; the durable transcript row
		// must still be treated as observed-and-expired, not as cold resume.
		expect(ledger.getRecord(evictedObservationId)).toBeUndefined();
		expect(ledger.getReleasedLifetime(evictedObservationId)).toMatchObject({ mode: "ephemeral" });
		vi.advanceTimersByTime(10_000);

		helpers.renderSessionContext({
			messages: [
				{
					role: "custom",
					customType: "irc:incoming",
					content: "row 0",
					display: true,
					attribution: "agent",
					timestamp: 0,
					details: {
						observationId: evictedObservationId,
						from: "peer",
						message: "row 0",
						excludeFromContext: true,
					},
				},
			],
		} as unknown as SessionContext);

		expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).not.toContain("[IRC]");
		expect(helpers.getRenderedIrcInlineComponents().has(evictedObservationId)).toBe(false);
	});

	it("keeps an evicted persistent transcript-only IRC row across rebuild", () => {
		vi.useFakeTimers({ now: 0 });
		const { ctx, ledger, helpers, chatContainer } = makeContext();
		const evictedObservationId = "evicted-persistent";
		ledger.observe(
			{
				observationId: evictedObservationId,
				kind: "relay",
				from: "peer",
				to: "you",
				text: "relay 0",
				timestamp: 0,
			},
			false,
		);
		for (let index = 0; index < IRC_OBSERVATION_LEDGER_MAX_RECORDS; index++) {
			ledger.observe(
				{
					observationId: `filler-${index}`,
					kind: "incoming",
					from: "peer",
					to: "you",
					text: `filler ${index}`,
					timestamp: index + 1,
				},
				true,
			);
		}
		expect(ledger.getRecord(evictedObservationId)).toBeUndefined();
		expect(ledger.getReleasedLifetime(evictedObservationId)).toMatchObject({ mode: "persistent" });
		vi.advanceTimersByTime(10_000);

		helpers.renderSessionContext({
			messages: [
				{
					role: "custom",
					customType: "irc:incoming",
					content: "relay 0",
					display: true,
					attribution: "agent",
					timestamp: 0,
					details: {
						observationId: evictedObservationId,
						from: "peer",
						message: "relay 0",
						excludeFromContext: true,
					},
				},
			],
		} as unknown as SessionContext);

		expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("relay 0");
		expect(helpers.getRenderedIrcInlineComponents().has(evictedObservationId)).toBe(true);

		new EventController(ctx).reconcileIrcExpiryTimers(helpers.getRenderedIrcInlineComponents());

		expect(Bun.stripANSI(chatContainer.render(100).join("\n"))).toContain("relay 0");
		expect(helpers.getRenderedIrcInlineComponents().has(evictedObservationId)).toBe(true);
	});

	it("removes inline components that expire between rendering and reconciliation", () => {
		vi.useFakeTimers({ now: 0 });
		const { ctx, ledger, helpers, chatContainer } = makeContext();
		ledger.observe(
			{
				observationId: "expired-during-rebuild",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "hello",
				timestamp: 0,
			},
			true,
		);
		helpers.renderSessionContext(emptyContext);
		expect(chatContainer.children).toHaveLength(2);

		vi.advanceTimersByTime(10_000);
		new EventController(ctx).reconcileIrcExpiryTimers(helpers.getRenderedIrcInlineComponents());

		expect(chatContainer.children).toHaveLength(0);
		expect(helpers.getRenderedIrcInlineComponents().has("expired-during-rebuild")).toBe(false);
	});

	it("removes inline components that cross their deadline between projection and timer scheduling", () => {
		vi.useFakeTimers({ now: 0 });
		const { ctx, ledger, helpers, chatContainer } = makeContext();
		ledger.observe(
			{
				observationId: "expires-mid-reconcile",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "hello",
				timestamp: 0,
			},
			true,
		);
		helpers.renderSessionContext(emptyContext);
		expect(chatContainer.children).toHaveLength(2);

		// The projection snapshot (single clock read #1) sees the record alive
		// at 9_999; the scheduler's own single clock read (#2) crosses the
		// deadline at 10_001 — the previously missed scheduling boundary now
		// owned by #scheduleIrcExpiry's cleanup path.
		const realNow = Date.now;
		let calls = 0;
		Date.now = () => (++calls === 1 ? 9_999 : 10_001);
		try {
			new EventController(ctx).reconcileIrcExpiryTimers(helpers.getRenderedIrcInlineComponents());
		} finally {
			Date.now = realNow;
		}

		expect(chatContainer.children).toHaveLength(0);
		expect(helpers.getRenderedIrcInlineComponents().has("expires-mid-reconcile")).toBe(false);
	});

	it("arms an expiry timer even when a legacy recheck window would have crossed the deadline", () => {
		// Root-cause regression for the split-clock-read defect: reads are
		// 9_999 (projection), 9_999 (what the removed reconcile-loop recheck
		// would have seen), 10_001 (what the old scheduler's separate read saw,
		// making it silently skip timer creation). The fixed implementation
		// performs only two reads and arms a timer from the second (alive)
		// read, so advancing fake time must remove the row.
		vi.useFakeTimers({ now: 0 });
		const { ctx, ledger, helpers, chatContainer } = makeContext();
		ledger.observe(
			{
				observationId: "legacy-recheck-window",
				kind: "incoming",
				from: "peer",
				to: "you",
				text: "hello",
				timestamp: 0,
			},
			true,
		);
		helpers.renderSessionContext(emptyContext);
		expect(chatContainer.children).toHaveLength(2);

		const realNow = Date.now;
		let calls = 0;
		Date.now = () => (++calls <= 2 ? 9_999 : 10_001);
		try {
			new EventController(ctx).reconcileIrcExpiryTimers(helpers.getRenderedIrcInlineComponents());
		} finally {
			Date.now = realNow;
		}

		// The row must not be stuck: either it was removed synchronously or a
		// timer was armed. With the fixed two-read implementation a 1ms timer
		// exists; fire it and assert removal.
		vi.advanceTimersByTime(2);
		expect(chatContainer.children).toHaveLength(0);
	});

	it("keeps persisted IRC observations between surrounding messages across rebuilds", () => {
		const { ledger, helpers, chatContainer } = makeContext();
		ledger.observe(
			{ observationId: "persisted", kind: "incoming", from: "peer", to: "you", text: "middle", timestamp: 0 },
			false,
		);
		const context = {
			messages: [
				{ role: "user", content: "before", timestamp: 0 },
				{
					role: "custom",
					customType: "irc:incoming",
					content: "middle",
					display: true,
					attribution: "agent",
					timestamp: 0,
					details: { observationId: "persisted", from: "peer", message: "middle" },
				},
				{ role: "user", content: "after", timestamp: 1 },
			],
		} as unknown as SessionContext;

		for (let rebuild = 0; rebuild < 2; rebuild++) {
			chatContainer.clear();
			helpers.renderSessionContext(context);
			const transcript = Bun.stripANSI(chatContainer.render(100).join("\n"));
			expect(transcript.indexOf("before")).toBeLessThan(transcript.indexOf("[IRC]"));
			expect(transcript.indexOf("[IRC]")).toBeLessThan(transcript.indexOf("after"));
			expect(helpers.getRenderedIrcInlineComponents().size).toBe(1);
			expect(chatContainer.children).toHaveLength(4);
		}
	});

	it("excludes off-branch persistent IRC observations on branch navigation", () => {
		// Regression test for fix/tree-irc-flood:
		// When switching branches, persistent observations from other branches
		// should not appear in the new branch's transcript.
		// Runtime-only persistent relay observations should not appear on other branches.
		const branchAEntryId = "entry-branch-a";
		const branchBEntryId = "entry-branch-b";
		const { ledger, helpers, chatContainer, mockSessionManager } = makeContext([branchAEntryId]);

		// Simulate branch A with a persistent IRC observation (relay observed while panel was closed)
		const branchAObservation = {
			observationId: "branch-a-relay",
			kind: "relay" as const,
			from: "alice",
			to: "charlie",
			text: "relay from branch A",
			timestamp: 0,
		};
		ledger.observe(branchAObservation, false, branchAEntryId); // persistent, anchored to branch A

		// Render branch A's context (relay not in history, so it appears only in tail)
		helpers.renderSessionContext({ messages: [] } as unknown as SessionContext);
		let transcript = Bun.stripANSI(chatContainer.render(100).join("\n"));
		expect(transcript).toContain("relay from branch A");
		expect(helpers.getRenderedIrcInlineComponents().has("branch-a-relay")).toBe(true);

		// Switch to branch B by updating the session manager's branch
		chatContainer.clear();
		helpers.resetRenderedIrcInlineComponents();
		mockSessionManager.getBranch = () => [{ id: branchBEntryId } as any];

		// Add a runtime-only persistent relay observation anchored to branch B
		const branchBObservation = {
			observationId: "branch-b-relay",
			kind: "relay" as const,
			from: "bob",
			to: "charlie",
			text: "relay from branch B",
			timestamp: 1000,
		};
		ledger.observe(branchBObservation, false, branchBEntryId); // persistent, anchored to branch B

		// Render branch B's context (empty messages, no IRC entries)
		helpers.renderSessionContext({ messages: [] } as unknown as SessionContext);

		// Verify branch B's transcript:
		// - Should NOT contain branch A's relay (anchored to branch A entry, which is not on branch B)
		// - Should contain branch B's relay (anchored to branch B entry)
		transcript = Bun.stripANSI(chatContainer.render(100).join("\n"));
		expect(transcript).not.toContain("relay from branch A");
		expect(transcript).toContain("relay from branch B");
		expect(helpers.getRenderedIrcInlineComponents().has("branch-a-relay")).toBe(false);
		expect(helpers.getRenderedIrcInlineComponents().has("branch-b-relay")).toBe(true);
	});

	it("retains runtime-only persistent observations after same-branch rebuild", () => {
		// When rendering the same branch multiple times (e.g., reconcile-same-transcript),
		// runtime-only persistent observations anchored to that branch should persist.
		const branchAEntryId = "entry-branch-a";
		const { ledger, helpers, chatContainer, mockSessionManager } = makeContext([branchAEntryId]);

		// Observe a persistent relay on branch A
		const relayObservation = {
			observationId: "persistent-relay",
			kind: "relay" as const,
			from: "alice",
			to: "bob",
			text: "persistent message",
			timestamp: 0,
		};
		ledger.observe(relayObservation, false, branchAEntryId);

		// First render of branch A
		helpers.renderSessionContext({ messages: [] } as unknown as SessionContext);
		let transcript = Bun.stripANSI(chatContainer.render(100).join("\n"));
		expect(transcript).toContain("persistent message");

		// Same-branch rebuild (simulating reconcile-same-transcript)
		chatContainer.clear();
		helpers.resetRenderedIrcInlineComponents();
		// Branch is still A
		mockSessionManager.getBranch = () => [{ id: branchAEntryId } as any];

		// Re-render the same branch
		helpers.renderSessionContext({ messages: [] } as unknown as SessionContext);

		// The observation should still appear
		transcript = Bun.stripANSI(chatContainer.render(100).join("\n"));
		expect(transcript).toContain("persistent message");
		expect(helpers.getRenderedIrcInlineComponents().has("persistent-relay")).toBe(true);
	});
});
