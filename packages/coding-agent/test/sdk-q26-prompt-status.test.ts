import { describe, expect, it } from "bun:test";
import {
	createPromptReconciliation,
	PROMPT_RECONCILIATION_ACTIVE_CAPACITY,
	PROMPT_RECONCILIATION_TERMINAL_CAPACITY,
	sanitizePromptFailure,
} from "../src/sdk/bus/prompt-reconciliation";
import { CursorRegistry, QueryHandlers, RevisionStore } from "../src/sdk/host/query/index.js";
import { createInvocationReconciliation } from "../src/sdk/host/session-runtime";
import { formatPromptFailureForLocalLog } from "../src/sdk/prompt-failure";
import { SessionHeldError } from "../src/session/session-owner-holder";

const correlation = (n = 1) => ({ commandId: `command-${n}`, turnId: `turn-${n}` });

function clocked(start = 1_000_000) {
	let now = start;
	return {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

describe("prompt reconciliation record", () => {
	it("tracks accepted -> in_flight -> terminal_ok with timestamps, reconciled by pair and clientRef", () => {
		const clock = clocked();
		const rec = createPromptReconciliation({ now: clock.now });
		rec.noteAccepted(correlation(), "ref-1");
		expect(rec.lookup({ commandId: "command-1", turnId: "turn-1" })).toEqual({
			status: "accepted",
			receiptState: "absent",
			commandId: "command-1",
			turnId: "turn-1",
			clientRef: "ref-1",
			acceptedAt: clock.now(),
		});
		rec.noteTransition(correlation(), { type: "agent_start" });
		expect(rec.lookup({ clientRef: "ref-1" })).toEqual({
			status: "in_flight",
			receiptState: "absent",
			commandId: "command-1",
			turnId: "turn-1",
			clientRef: "ref-1",
			acceptedAt: clock.now(),
			startedAt: clock.now(),
		});
		rec.noteTransition(correlation(), { type: "agent_end", finalText: "completed" });
		expect(rec.lookup({ commandId: "command-1", turnId: "turn-1" })).toEqual({
			status: "terminal_ok",
			receiptState: "present",
			commandId: "command-1",
			turnId: "turn-1",
			clientRef: "ref-1",
			acceptedAt: clock.now(),
			startedAt: clock.now(),
			terminalAt: clock.now(),
		});
	});

	it("records failed with bounded sanitized error metadata and first terminal wins", () => {
		const rec = createPromptReconciliation();
		rec.noteAccepted(correlation());
		rec.noteTransition(correlation(), {
			type: "agent_failed",
			error: Object.assign(new Error(`line one\nline two\t${"x".repeat(600)}`), { code: "provider_down" }),
		});
		// A duplicate/conflicting terminal transition is a no-op.
		rec.noteTransition(correlation(), { type: "agent_end" });
		const result = rec.lookup({ commandId: "command-1", turnId: "turn-1" });
		expect(result.status).toBe("failed");
		if (result.status !== "failed") throw new Error("expected failed");
		expect(result.error.code).toBe("provider_down");
		expect(result.error.message).not.toMatch(/[\t\r\n]/);
		expect(result.error.message.length).toBeLessThanOrEqual(512);
		expect(result.terminalAt).toBeGreaterThan(0);
	});

	it("records a turn refused for a held session under the broker's live_session code", () => {
		// A queued or continued turn refused after acceptance (another process now holds the session)
		// fails through agent_failed; its record carries the code remote clients read for a held session.
		const rec = createPromptReconciliation();
		rec.noteAccepted(correlation(7), "ref-held");
		rec.noteTransition(correlation(7), {
			type: "agent_failed",
			error: new SessionHeldError("held-session", { surface: "terminal", pid: 4242 }),
		});
		expect(rec.lookup({ clientRef: "ref-held" })).toMatchObject({
			status: "failed",
			error: { code: "live_session", message: "Prompt submission failed." },
		});
	});

	it("accepts explicit cancellation and non-text activity without a visible receipt", () => {
		const rec = createPromptReconciliation();
		rec.noteAccepted(correlation(4), "ref-cancelled");
		rec.noteTransition(correlation(4), {
			type: "agent_end",
			outcome: { kind: "stopped", reason: "cancelled", provenance: "client_cancel" },
		});
		expect(rec.lookup({ clientRef: "ref-cancelled" })).toMatchObject({
			status: "terminal_ok",
			receiptState: "missing",
		});

		rec.noteAccepted(correlation(5), "ref-activity");
		rec.noteTransition(correlation(5), { type: "agent_end", hasActivity: true });
		expect(rec.lookup({ clientRef: "ref-activity" })).toMatchObject({
			status: "terminal_ok",
			receiptState: "missing",
		});
	});

	it("retains only a safe-token code and never exposes arbitrary failure text", () => {
		for (const error of [
			undefined,
			new Error("prompt text /home/alice/private bearer sk-secret https://user:pass@example.com?q=token"),
			Object.assign(new Error("provider payload"), { code: `bad code! ${"x".repeat(100)}` }),
		]) {
			expect(sanitizePromptFailure(error)).toEqual({ code: "internal", message: "Prompt submission failed." });
		}
		expect(sanitizePromptFailure(Object.assign(new Error("boom"), { code: "ok_code-1.2" }))).toEqual({
			code: "ok_code-1.2",
			message: "Prompt submission failed.",
		});
		const throwingCode = Object.create(null, {
			code: {
				get() {
					throw new Error("code accessor failed");
				},
			},
		});
		expect(sanitizePromptFailure(throwingCode)).toEqual({ code: "internal", message: "Prompt submission failed." });
		expect(formatPromptFailureForLocalLog(new Error("provider unavailable"))).toContain("provider unavailable");
		const malformedError = new Error("provider unavailable");
		Object.defineProperty(malformedError, "stack", { value: { invalid: true } });
		expect(formatPromptFailureForLocalLog(malformedError)).toBe("provider unavailable");
	});

	it("reports unknown for a wrong commandId/turnId pair even when the commandId exists", () => {
		const rec = createPromptReconciliation();
		rec.noteAccepted(correlation());
		expect(rec.lookup({ commandId: "command-1", turnId: "turn-other" })).toEqual({
			status: "unknown",
			receiptState: "unknown",
		});
		expect(rec.lookup({ commandId: "command-other", turnId: "turn-1" })).toEqual({
			status: "unknown",
			receiptState: "unknown",
		});
	});

	it("reports unknown after session-runtime restart", () => {
		const beforeRestart = createPromptReconciliation();
		beforeRestart.noteAccepted(correlation(), "restart-ref");
		expect(beforeRestart.lookup({ clientRef: "restart-ref" })).toMatchObject({ status: "accepted" });
		const afterRestart = createPromptReconciliation();
		expect(afterRestart.lookup({ clientRef: "restart-ref" })).toEqual({ status: "unknown", receiptState: "unknown" });
		expect(afterRestart.lookup(correlation())).toEqual({ status: "unknown", receiptState: "unknown" });
	});

	it("never ages an active record into terminal", () => {
		const clock = clocked();
		const rec = createPromptReconciliation({ now: clock.now });
		rec.noteAccepted(correlation(), "ref-1");
		rec.noteTransition(correlation(), { type: "agent_start" });
		clock.advance(24 * 60 * 60_000);
		expect(rec.lookup({ clientRef: "ref-1" })).toMatchObject({ status: "in_flight" });
		expect(() => rec.admit("ref-1")).toThrowError(/never reuse a clientRef/);
	});

	it("retains terminal records and their clientRefs until capacity eviction", () => {
		const clock = clocked();
		const rec = createPromptReconciliation({ now: clock.now });
		rec.noteAccepted(correlation(), "ref-1");
		rec.noteTransition(correlation(), { type: "agent_start" });
		rec.noteTransition(correlation(), { type: "agent_end", finalText: "completed" });
		expect(rec.lookup({ clientRef: "ref-1" })).toMatchObject({ status: "terminal_ok" });
		clock.advance(24 * 60 * 60_000);
		expect(() => rec.admit("ref-1")).toThrowError(/never reuse a clientRef/);
		expect(rec.lookup({ clientRef: "ref-1" })).toMatchObject({ status: "terminal_ok" });
		expect(rec.lookup({ commandId: "command-1", turnId: "turn-1" })).toMatchObject({ status: "terminal_ok" });

		for (let n = 2; n <= PROMPT_RECONCILIATION_TERMINAL_CAPACITY + 1; n++) {
			rec.noteAccepted(correlation(n), `ref-${n}`);
			rec.noteTransition(correlation(n), { type: "agent_end", finalText: "completed" });
			clock.advance(1);
		}
		expect(rec.lookup({ clientRef: "ref-1" })).toEqual({ status: "unknown", receiptState: "unknown" });
		expect(() => rec.admit("ref-1")).not.toThrow();
	});

	it("rejects a retained duplicate clientRef before execution", () => {
		const rec = createPromptReconciliation();
		rec.admit("ref-1");
		rec.noteAccepted(correlation(), "ref-1");
		let code: string | undefined;
		try {
			rec.admit("ref-1");
		} catch (error) {
			code = (error as { code?: string }).code;
		}
		expect(code).toBe("client_ref_conflict");
		expect(() => rec.admit("ref-2")).not.toThrow();
	});

	it("rejects new submissions at active capacity without falsifying state", () => {
		const rec = createPromptReconciliation();
		for (let n = 1; n <= PROMPT_RECONCILIATION_ACTIVE_CAPACITY; n++) rec.noteAccepted(correlation(n));
		let code: string | undefined;
		try {
			rec.admit();
		} catch (error) {
			code = (error as { code?: string }).code;
		}
		expect(code).toBe("reconciliation_capacity");
		expect(rec.lookup({ commandId: "command-1", turnId: "turn-1" })).toMatchObject({ status: "accepted" });
		rec.noteTransition(correlation(1), { type: "agent_end" });
		expect(() => rec.admit()).not.toThrow();
	});

	it("bounds terminal retention by capacity, evicting oldest terminal records first", () => {
		const clock = clocked();
		const rec = createPromptReconciliation({ now: clock.now });
		for (let n = 1; n <= PROMPT_RECONCILIATION_TERMINAL_CAPACITY + 1; n++) {
			rec.noteAccepted(correlation(n));
			rec.noteTransition(correlation(n), { type: "agent_end", finalText: "completed" });
			clock.advance(1);
		}
		expect(rec.lookup({ commandId: "command-1", turnId: "turn-1" })).toEqual({
			status: "unknown",
			receiptState: "unknown",
		});
		expect(
			rec.lookup({
				commandId: `command-${PROMPT_RECONCILIATION_TERMINAL_CAPACITY + 1}`,
				turnId: `turn-${PROMPT_RECONCILIATION_TERMINAL_CAPACITY + 1}`,
			}),
		).toMatchObject({ status: "terminal_ok" });
	});

	it("evicts terminal capacity by terminalAt order, not acceptance order", () => {
		const clock = clocked();
		const rec = createPromptReconciliation({ now: clock.now });
		// An early acceptance stays active while later records fill terminal capacity.
		rec.noteAccepted({ commandId: "command-early", turnId: "turn-early" }, "ref-early");
		for (let n = 1; n <= PROMPT_RECONCILIATION_TERMINAL_CAPACITY; n++) {
			rec.noteAccepted(correlation(n));
			rec.noteTransition(correlation(n), { type: "agent_end" });
			clock.advance(1);
		}
		// The early record terminates LAST (newest terminalAt), so capacity eviction
		// must drop the oldest terminal record, not the newly terminal one.
		rec.noteTransition(
			{ commandId: "command-early", turnId: "turn-early" },
			{ type: "agent_end", finalText: "completed" },
		);
		expect(rec.lookup({ clientRef: "ref-early" })).toMatchObject({ status: "terminal_ok" });
		expect(rec.lookup({ commandId: "command-1", turnId: "turn-1" })).toEqual({
			status: "unknown",
			receiptState: "unknown",
		});
	});

	it("holds admission reservations across overlapping preflights until acceptance or release", () => {
		const rec = createPromptReconciliation();
		rec.admit("ref-1");
		// An overlapping preflight with the same ref conflicts BEFORE any acceptance.
		expect(() => rec.admit("ref-1")).toThrowError(/never reuse a clientRef/);
		// Rejected/cancelled preflight: the reservation is released and the ref is free.
		rec.releaseAdmission("ref-1");
		expect(() => rec.admit("ref-1")).not.toThrow();
		// Acceptance transitions the reservation into a retained record.
		rec.noteAccepted(correlation(), "ref-1");
		expect(() => rec.admit("ref-1")).toThrowError(/never reuse a clientRef/);
		expect(rec.lookup({ clientRef: "ref-1" })).toMatchObject({ status: "accepted" });
	});

	it("counts reserved admission slots against active capacity", () => {
		const rec = createPromptReconciliation();
		for (let n = 1; n <= PROMPT_RECONCILIATION_ACTIVE_CAPACITY; n++) rec.admit();
		let code: string | undefined;
		try {
			rec.admit();
		} catch (error) {
			code = (error as { code?: string }).code;
		}
		expect(code).toBe("reconciliation_capacity");
		rec.releaseAdmission();
		expect(() => rec.admit()).not.toThrow();
	});

	it("keeps reservation accounting exactly-once under duplicate transitions", () => {
		const rec = createPromptReconciliation();
		rec.admit("ref-a");
		rec.admit("ref-b");
		rec.releaseAdmission("ref-a");
		// A stale duplicate release is a no-op: ref-b remains reserved and counted.
		rec.releaseAdmission("ref-a");
		expect(() => rec.admit("ref-b")).toThrowError(/never reuse a clientRef/);
		for (let n = 1; n <= PROMPT_RECONCILIATION_ACTIVE_CAPACITY - 1; n++) rec.admit();
		// ref-b's reservation plus 127 fresh admissions fill capacity exactly.
		expect(() => rec.admit()).toThrowError(/Too many active/);
	});

	it("consumes only one reservation on duplicate acceptance", () => {
		const rec = createPromptReconciliation();
		rec.admit("ref-x");
		rec.noteAccepted(correlation(1), "ref-x");
		// A duplicate acceptance is a no-op for reservation accounting.
		rec.noteAccepted(correlation(1), "ref-x");
		rec.admit("ref-y");
		rec.releaseAdmission("ref-y");
		// One active record plus 127 fresh admissions fill capacity exactly.
		for (let n = 1; n <= PROMPT_RECONCILIATION_ACTIVE_CAPACITY - 1; n++) rec.admit();
		expect(() => rec.admit()).toThrowError(/Too many active/);
	});

	it("surfaces a late agent_failed reason on a record already made terminal by agent_end", () => {
		const clock = clocked();
		const rec = createPromptReconciliation({ now: clock.now });
		rec.noteAccepted(correlation(), "ref-late");
		rec.noteTransition(correlation(), { type: "agent_start" });
		rec.noteTransition(correlation(), { type: "agent_end", finalText: "completed" });
		const settled = rec.lookup({ clientRef: "ref-late" });
		if (settled.status !== "terminal_ok") throw new Error("expected terminal_ok");
		expect(settled.error).toBeUndefined();
		const activeBefore = rec.activeCount();
		// The reason arrives from a different path than the one that claimed the terminal.
		clock.advance(5_000);
		rec.noteTransition(correlation(), {
			type: "agent_failed",
			error: Object.assign(new Error("socket closed"), { code: "transport_reset" }),
		});
		const enriched = rec.lookup({ clientRef: "ref-late" });
		if (enriched.status !== "terminal_ok") throw new Error("expected the terminal outcome to be preserved");
		expect(enriched.error).toEqual({ code: "transport_reset", message: "Prompt submission failed." });
		// Enrichment only: no resurrection, no re-timestamping, no new active slot.
		expect(enriched.terminalAt).toBe(settled.terminalAt);
		expect(rec.activeCount()).toBe(activeBefore);
		expect(rec.activeCount()).toBe(0);
	});

	it("keeps the first recorded reason when later agent_failed frames disagree", () => {
		const rec = createPromptReconciliation();
		rec.noteAccepted(correlation(1), "ref-first");
		rec.noteTransition(correlation(1), { type: "agent_end", finalText: "completed" });
		rec.noteTransition(correlation(1), {
			type: "agent_failed",
			error: Object.assign(new Error("first"), { code: "transport_reset" }),
		});
		rec.noteTransition(correlation(1), {
			type: "agent_failed",
			error: Object.assign(new Error("second"), { code: "generic_late" }),
		});
		const enriched = rec.lookup({ clientRef: "ref-first" });
		if (enriched.status !== "terminal_ok") throw new Error("expected terminal_ok");
		expect(enriched.error?.code).toBe("transport_reset");
		// A record that already failed with a specific reason is equally immune.
		rec.noteAccepted(correlation(2));
		rec.noteTransition(correlation(2), {
			type: "agent_failed",
			error: Object.assign(new Error("specific"), { code: "provider_down" }),
		});
		rec.noteTransition(correlation(2), {
			type: "agent_failed",
			error: Object.assign(new Error("generic"), { code: "generic_late" }),
		});
		const failed = rec.lookup(correlation(2));
		if (failed.status !== "failed") throw new Error("expected failed");
		expect(failed.error.code).toBe("provider_down");
	});

	it("ignores agent_start and agent_end after terminal while keeping the enriched reason", () => {
		const clock = clocked();
		const rec = createPromptReconciliation({ now: clock.now });
		rec.noteAccepted(correlation(3), "ref-frozen");
		rec.noteTransition(correlation(3), { type: "agent_start" });
		const startedAt = clock.now();
		clock.advance(10);
		rec.noteTransition(correlation(3), { type: "agent_end", finalText: "completed" });
		const terminalAt = clock.now();
		rec.noteTransition(correlation(3), {
			type: "agent_failed",
			error: Object.assign(new Error("late"), { code: "transport_reset" }),
		});
		clock.advance(60_000);
		rec.noteTransition(correlation(3), { type: "agent_start" });
		rec.noteTransition(correlation(3), { type: "agent_end", finalText: "completed" });
		expect(rec.lookup({ clientRef: "ref-frozen" })).toEqual({
			status: "terminal_ok",
			commandId: "command-3",
			turnId: "turn-3",
			clientRef: "ref-frozen",
			acceptedAt: startedAt,
			startedAt,
			terminalAt,
			receiptState: "present",
			error: { code: "transport_reset", message: "Prompt submission failed." },
		});
		expect(rec.activeCount()).toBe(0);
	});
});

function surface(
	getTurnResult?: (selector: {
		kind: "prompt" | "skill";
		commandId?: string;
		turnId?: string;
		clientRef?: string;
	}) => unknown,
) {
	return {
		getTranscriptEntries: () => [],
		getContextSnapshot: () => ({}),
		getGoalState: () => [],
		getTodoState: () => [],
		getDiff: () => [],
		getUsage: () => ({}),
		getModels: () => [],
		getSkillState: () => [],
		getGates: () => [],
		getConfigItems: () => [],
		getSessionMetadata: () => ({}),
		getStats: () => ({}),
		getBranchCandidates: () => [],
		getLastAssistant: () => ({}),
		getCapabilities: () => ({}),
		getAuthProviders: () => [],
		getTools: () => [],
		getQueueMessages: () => [],
		getExtensions: () => [],
		getJobs: () => [],
		...(getTurnResult ? { getTurnResult } : {}),
	};
}

function handlers(
	getTurnResult?: (selector: {
		kind: "prompt" | "skill";
		commandId?: string;
		turnId?: string;
		clientRef?: string;
	}) => unknown,
) {
	const store = new RevisionStore("s1");
	const cursors = new CursorRegistry("token", store);
	return new QueryHandlers(surface(getTurnResult) as never, "s1", store, cursors);
}

describe("turn.result query handler and retained aliases", () => {
	it("delegates the prompt alias with an injected prompt kind", async () => {
		const seen: unknown[] = [];
		const h = handlers(selector => {
			seen.push(selector);
			return { kind: "prompt", status: "in_flight", commandId: "c1", turnId: "t1", acceptedAt: 1, startedAt: 2 };
		});
		const response = await h.dispatch({
			query: "turn.prompt_status",
			input: { commandId: "c1", turnId: "t1" },
			connectionId: "c",
		});
		expect(response).toMatchObject({ ok: true, result: { kind: "prompt", status: "in_flight" } });
		expect(seen).toEqual([{ kind: "prompt", commandId: "c1", turnId: "t1" }]);
	});
	it("delegates the skill alias with an injected skill kind", async () => {
		const seen: unknown[] = [];
		const h = handlers(selector => {
			seen.push(selector);
			return { kind: "skill", status: "in_flight", commandId: "c1", turnId: "t1", acceptedAt: 1, startedAt: 2 };
		});
		const response = await h.dispatch({
			query: "skill.invoke_status",
			input: { commandId: "c1", turnId: "t1" },
			connectionId: "c",
		});
		expect(response).toMatchObject({ ok: true, result: { kind: "skill", status: "in_flight" } });
		expect(seen).toEqual([{ kind: "skill", commandId: "c1", turnId: "t1" }]);
	});

	it("requires kind on the canonical Q26 query", async () => {
		const seen: unknown[] = [];
		const h = handlers(selector => {
			seen.push(selector);
			return {
				kind: "prompt",
				status: "accepted",
				commandId: "c1",
				turnId: "t1",
				clientRef: "ref-1",
				acceptedAt: 1,
			};
		});
		const missingKind = await h.dispatch({ query: "Q26", input: { clientRef: "ref-1" }, connectionId: "c" });
		expect(missingKind).toMatchObject({ ok: false, error: { code: "invalid_request" } });
		const response = await h.dispatch({
			query: "Q26",
			input: { kind: "prompt", clientRef: "ref-1" },
			connectionId: "c",
		});
		expect(response).toMatchObject({ ok: true, result: { kind: "prompt", status: "accepted", clientRef: "ref-1" } });
		expect(seen).toEqual([{ kind: "prompt", clientRef: "ref-1" }]);
	});

	it("normalizes a padded clientRef before alias delegation", async () => {
		const seen: unknown[] = [];
		const h = handlers(selector => {
			seen.push(selector);
			return {
				kind: "prompt",
				status: "accepted",
				commandId: "c1",
				turnId: "t1",
				clientRef: "ref-1",
				acceptedAt: 1,
			};
		});
		const response = await h.dispatch({
			query: "turn.prompt_status",
			input: { clientRef: "  ref-1 " },
			connectionId: "c",
		});
		expect(response.ok).toBe(true);
		expect(seen).toEqual([{ kind: "prompt", clientRef: "ref-1" }]);
	});

	it("rejects a partial commandId/turnId pair", async () => {
		const h = handlers(() => ({}));
		for (const input of [{ commandId: "c1" }, { turnId: "t1" }]) {
			const response = await h.dispatch({ query: "turn.prompt_status", input, connectionId: "c" });
			expect(response).toMatchObject({ ok: false, error: { code: "invalid_request" } });
		}
	});

	it("rejects combined, missing, blank, overlength, and extra-field selectors", async () => {
		const h = handlers(() => ({}));
		const cases = [
			{ commandId: "c1", turnId: "t1", clientRef: "ref-1" },
			{},
			{ clientRef: "" },
			{ clientRef: "   " },
			{ clientRef: "x".repeat(129) },
			{ clientRef: "ref-1", extra: "nope" },
			{ commandId: "c1", turnId: "t1", bogus: 1 },
		];
		for (const input of cases) {
			const response = await h.dispatch({ query: "turn.prompt_status", input, connectionId: "c" });
			expect(response).toMatchObject({ ok: false, error: { code: "invalid_request" } });
		}
	});

	it("rejects cursors as unreachable continuation", async () => {
		const h = handlers(() => ({}));
		const response = await h.dispatch({
			query: "turn.prompt_status",
			input: { clientRef: "ref-1" },
			cursor: "any-cursor",
			connectionId: "c",
		});
		expect(response).toMatchObject({ ok: false, error: { code: "invalid_request" } });
	});

	it("gates on installedQueries", async () => {
		const store = new RevisionStore("s1");
		const cursors = new CursorRegistry("token", store);
		const restricted = {
			...surface(() => ({})),
			installedQueries: new Set(["models.list/current"]),
		};
		const h = new QueryHandlers(restricted as never, "s1", store, cursors);
		const response = await h.dispatch({ query: "turn.prompt_status", input: { clientRef: "r" }, connectionId: "c" });
		expect(response).toMatchObject({ ok: false, error: { code: "operation_not_session_owned" } });
	});
});

describe("turn.result evictedThrough watermark (gajae-way#910)", () => {
	// The host's default turn.result surface is `reconciliation.lookupResult`.
	function served() {
		const reconciliation = createInvocationReconciliation();
		const h = handlers(selector => reconciliation.lookupResult(selector.kind, selector));
		const query = async (clientRef: string) =>
			(await h.dispatch({ query: "turn.result", input: { kind: "prompt", clientRef }, connectionId: "c" })) as {
				ok: boolean;
				result: Record<string, unknown>;
			};
		const complete = async (i: number) => {
			const correlation = { commandId: `cmd-${i}`, turnId: `turn-${i}` };
			reconciliation.admit("prompt", `ref-${i}`);
			await reconciliation.noteAccepted("prompt", correlation, `ref-${i}`);
			await reconciliation.noteTransition("prompt", correlation, {
				type: "agent_end",
				outcome: { kind: "stopped", reason: "end_turn", provenance: "agent" },
			});
		};
		return { reconciliation, query, complete };
	}

	it("an unknown clientRef reports the ledger's creation time when nothing has been trimmed", async () => {
		const before = Date.now();
		const { query } = served();
		const after = Date.now();
		const response = await query("never-submitted");
		expect(response.ok).toBe(true);
		expect(response.result).toMatchObject({ status: "unknown", receiptState: "unknown" });
		expect(response.result.evictedThrough).toBeGreaterThanOrEqual(before);
		expect(response.result.evictedThrough).toBeLessThanOrEqual(after);
	});

	it("a prompt trimmed by the terminal capacity reads unknown with a watermark at or after its terminalAt", async () => {
		const { query, complete } = served();
		await complete(0);
		const terminalAt = (await query("ref-0")).result.terminalAt as number;
		expect(typeof terminalAt).toBe("number");
		for (let i = 1; i <= 512; i++) await complete(i);
		const trimmed = await query("ref-0");
		expect(trimmed.result).toMatchObject({ status: "unknown", receiptState: "unknown" });
		expect(trimmed.result.evictedThrough).toBeGreaterThanOrEqual(terminalAt);
		// The oldest retained record ended no earlier than the watermark.
		const retained = (await query("ref-1")).result;
		expect(retained.status).not.toBe("unknown");
		expect(retained.terminalAt as number).toBeGreaterThanOrEqual(trimmed.result.evictedThrough as number);
	});

	it("the watermark never moves backwards", async () => {
		const { query, complete } = served();
		for (let i = 0; i <= 512; i++) await complete(i);
		const first = (await query("missing")).result.evictedThrough as number;
		for (let i = 513; i <= 520; i++) await complete(i);
		const second = (await query("missing")).result.evictedThrough as number;
		expect(second).toBeGreaterThanOrEqual(first);
	});

	it("evictedThrough cannot reliably prove non-acceptance: a client cannot safely compare with their own submission time (gajae-way#910 limitation)", async () => {
		// This test documents why the documented contract claiming clients can use
		// evictedThrough for clock-based comparison is unreliable. The watermark is
		// host-local and wall-clock-based; clock skew or rollback can make an accepted
		// request appear unaccepted, prompting erroneous retry and duplication.
		//
		// Scenario: Client's clock is ahead of host clock (e.g., 100ms skew).
		// - Client records submission at 1000 ms
		// - Host receives and accepts it, but records terminalAt at 950 ms (host clock is behind)
		// - Later, another request terminates and causes eviction, raising watermark to ~950 ms
		// - Client naively compares: watermark (950) < submission time (1000) => claims non-acceptance
		// - Client retries, causing duplication
		//
		// This test captures an actual accepted and evicted prompt, proving it was
		// accepted but would be misread under clock-based comparison.
		
		const { query, complete } = served();
		
		// Accept and complete a prompt
		await complete(0);
		const firstResult = await query("ref-0");
		const terminalAt = firstResult.result.terminalAt as number;
		expect(firstResult.result.status).not.toBe("unknown");
		
		// Trim it by filling capacity
		for (let i = 1; i <= 512; i++) await complete(i);
		
		// Now ref-0 is evicted and unknown
		const evictedResult = await query("ref-0");
		expect(evictedResult.result).toMatchObject({ status: "unknown", receiptState: "unknown" });
		
		// The evictedThrough watermark is at or after terminalAt of the trimmed record.
		// In the presence of client-clock skew, this watermark could be earlier than
		// the client's recorded submission time, even though the prompt was accepted.
		// A client cannot safely use this for comparison (documented limitation).
		const evictedThrough = evictedResult.result.evictedThrough as number;
		expect(evictedThrough).toBeGreaterThanOrEqual(terminalAt);
		// The fact that evictedThrough >= terminalAt doesn't prove anything about
		// when the client submitted; under skew, watermark could still be < client time.
	});
});
