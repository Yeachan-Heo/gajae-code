import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createKindAwareReconciliation } from "../src/sdk/bus/kind-aware-reconciliation";
import { PROMPT_RECONCILIATION_TERMINAL_CAPACITY } from "../src/sdk/bus/prompt-reconciliation";
import {
	type DurableReconciliationRecord,
	type DurableTerminalScopeRecord,
	type EvictedTerminalKeyEntry,
	type ReconciliationStore,
	settleProcessRestart,
} from "../src/sdk/bus/reconciliation-store";
import {
	isLocalModelRefusal,
	MODEL_UNAVAILABLE_CODE,
	MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
	markLocalModelRefusal,
} from "../src/setup/model-onboarding-guidance";

class MemoryStore implements ReconciliationStore {
	readonly path = null;
	readonly sessionId = "steer-session";
	#records: DurableReconciliationRecord[] = [];
	#terminalScopes: DurableTerminalScopeRecord[] = [];
	#terminalKeys: EvictedTerminalKeyEntry[] = [];
	async transact(mutator: (records: DurableReconciliationRecord[]) => DurableReconciliationRecord[]): Promise<void> {
		this.#records = mutator(this.snapshot());
	}
	async transactTerminalScopes(
		mutator: (scopes: DurableTerminalScopeRecord[]) => DurableTerminalScopeRecord[],
	): Promise<void> {
		this.#terminalScopes = mutator(this.snapshotTerminalScopes());
	}
	async transactTerminalState(
		mutator: (state: { scopes: DurableTerminalScopeRecord[]; keys: EvictedTerminalKeyEntry[] }) => {
			scopes: DurableTerminalScopeRecord[];
			keys: EvictedTerminalKeyEntry[];
		},
	): Promise<void> {
		const next = mutator({ scopes: this.snapshotTerminalScopes(), keys: this.snapshotTerminalKeys() });
		this.#terminalScopes = next.scopes;
		this.#terminalKeys = next.keys;
	}
	async transactTerminalKeys(mutator: (keys: EvictedTerminalKeyEntry[]) => EvictedTerminalKeyEntry[]): Promise<void> {
		this.#terminalKeys = mutator(this.snapshotTerminalKeys());
	}
	snapshotTerminalKeys(): EvictedTerminalKeyEntry[] {
		return this.#terminalKeys.map(key => ({ ...key }));
	}
	async loadTerminalScopes(): Promise<DurableTerminalScopeRecord[]> {
		return this.snapshotTerminalScopes();
	}
	snapshotTerminalScopes(): DurableTerminalScopeRecord[] {
		return this.#terminalScopes.map(scope => ({ ...scope }));
	}
	async load(): Promise<DurableReconciliationRecord[]> {
		return this.snapshot();
	}
	snapshot(): DurableReconciliationRecord[] {
		return this.#records.map(record => ({ ...record }));
	}
	async delete(): Promise<void> {
		this.#records = [];
	}
}

describe("SDK steer reconciliation", () => {
	test("reserves digest without storing steer text and replays settled result", async () => {
		const store = new MemoryStore();
		const reconciliation = createKindAwareReconciliation({ store, now: () => 10 });
		const first = await reconciliation.reserveSteer("logical-1", "secret steer body");
		expect(first.replay).toBe(false);
		expect(JSON.stringify(store.snapshot())).not.toContain("secret steer body");
		expect(store.snapshot()[0]).toMatchObject({ kind: "steer", clientRef: "logical-1", status: "dispatching" });
		expect((store.snapshot()[0] as { textDigest: string }).textDigest).toMatch(/^[0-9a-f]{64}$/);
		await reconciliation.settleSteer("logical-1", "accepted");
		const replay = await reconciliation.reserveSteer("logical-1", "secret steer body");
		expect(replay).toMatchObject({
			replay: true,
			result: { clientRef: "logical-1", status: "accepted", acceptedAt: 10 },
		});
		expect(replay.result).toMatchObject({ commandId: expect.any(String), turnId: expect.any(String) });
	});

	test("same reference with another digest conflicts", async () => {
		const reconciliation = createKindAwareReconciliation({ store: new MemoryStore() });
		await reconciliation.reserveSteer("logical-1", "first");
		await expect(reconciliation.reserveSteer("logical-1", "second")).rejects.toMatchObject({
			code: "client_ref_conflict",
		});
	});

	test("dispatching projects uncertain and restart never redispatches", async () => {
		const store = new MemoryStore();
		const writer = createKindAwareReconciliation({ store, now: () => 10 });
		await writer.reserveSteer("logical-1", "body");
		await store.transact(records => settleProcessRestart(records, 20));
		const reader = createKindAwareReconciliation({ store, now: () => 20 });
		await reader.hydrateFromStore();
		expect(reader.lookupSteer("logical-1")).toMatchObject({
			status: "uncertain",
			error: { code: "process_restart_uncertain" },
		});
		expect(reader.lookupSteer("missing")).toEqual({ clientRef: "missing", status: "unknown" });
	});

	test("restart recovery preserves a persisted refusal as a known rejection", async () => {
		const store = new MemoryStore();
		const writer = createKindAwareReconciliation({ store, now: () => 10 });
		const reserved = await writer.reserveSteer("refused", "body");
		await writer.settleSteer("refused", "accepted");
		const refusal = Object.assign(new Error("provider detail"), { code: MODEL_UNAVAILABLE_CODE });
		markLocalModelRefusal(refusal);
		await writer.refuseSteer("refused", refusal, {
			commandId: reserved.result.commandId,
			turnId: reserved.result.turnId,
		});
		const reader = createKindAwareReconciliation({ store, now: () => 20 });
		await reader.hydrateFromStore();
		const result = reader.lookupSteer("refused");
		expect(result).toMatchObject({
			status: "rejected",
			error: { code: MODEL_UNAVAILABLE_CODE, message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE },
		});
		expect(isLocalModelRefusal((result as { error?: unknown }).error)).toBe(true);
	});

	test("migrates legacy ambiguous rejected steer rows to uncertain without redispatched replay", async () => {
		const store = new MemoryStore();
		const body = "legacy steer body";
		const textDigest = createHash("sha256").update(body).digest("hex");
		await store.transact(() => [
			{
				kind: "steer",
				clientRef: "legacy-rejected-ref",
				textDigest,
				createdAt: 1,
				acceptedAt: 1,
				commandId: "legacy-command",
				turnId: "legacy-turn",
				status: "rejected",
				settledAt: 2,
				error: { code: "busy", message: "Prompt submission failed." },
			},
		]);
		const reopened = createKindAwareReconciliation({ store, now: () => 50 });
		await reopened.hydrateFromStore();
		expect(reopened.lookupSteer("legacy-rejected-ref")).toMatchObject({
			status: "uncertain",
			terminalAt: 2,
			error: { code: "process_restart_uncertain" },
		});
		expect(store.snapshot()).toEqual([
			expect.objectContaining({
				kind: "steer",
				clientRef: "legacy-rejected-ref",
				status: "uncertain",
				settledAt: 2,
				error: expect.objectContaining({ code: "process_restart_uncertain" }),
			}),
		]);
		const replay = await reopened.reserveSteer("legacy-rejected-ref", body);
		expect(replay).toMatchObject({
			replay: true,
			result: {
				clientRef: "legacy-rejected-ref",
				status: "uncertain",
				error: { code: "process_restart_uncertain" },
			},
		});
	});

	test("preserves proven pre-send rejected steer rows across restart", async () => {
		const store = new MemoryStore();
		const body = "definitely unsent steer";
		const writer = createKindAwareReconciliation({ store, now: () => 10 });
		await writer.reserveSteer("pre-send-ref", body);
		await writer.settleSteer(
			"pre-send-ref",
			"rejected",
			Object.assign(new Error("busy"), { code: "busy", admitted: false }),
		);
		expect(writer.lookupSteer("pre-send-ref")).toMatchObject({
			status: "rejected",
			error: { code: "busy", admitted: false },
		});
		const reader = createKindAwareReconciliation({ store, now: () => 20 });
		await reader.hydrateFromStore();
		expect(reader.lookupSteer("pre-send-ref")).toMatchObject({
			status: "rejected",
			error: { code: "busy", admitted: false },
		});
		expect(await reader.reserveSteer("pre-send-ref", body)).toMatchObject({
			replay: true,
			result: { status: "rejected", error: { code: "busy", admitted: false } },
		});
	});

	test("a delayed refusal cannot overwrite an evicted clientRef reused by another execution", async () => {
		let now = 0;
		const store = new MemoryStore();
		const writer = createKindAwareReconciliation({ store, now: () => now });
		const original = await writer.reserveSteer("reused", "first body");
		const originalCorrelation = { commandId: original.result.commandId, turnId: original.result.turnId };
		await writer.settleSteer("reused", "accepted");
		for (let index = 0; index <= PROMPT_RECONCILIATION_TERMINAL_CAPACITY; index++) {
			now++;
			await writer.reserveSteer(`filler-${index}`, `filler-${index}`);
			await writer.settleSteer(`filler-${index}`, "accepted");
		}
		expect(writer.lookupSteer("reused")).toMatchObject({ status: "unknown" });

		const refusal = Object.assign(new Error("provider detail"), { code: MODEL_UNAVAILABLE_CODE });
		markLocalModelRefusal(refusal);
		// The evicted reservation is gone: the delayed refusal is a no-op, not an
		// unknown_client_ref failure that would retry forever.
		expect(await writer.refuseSteer("reused", refusal, originalCorrelation)).toBeUndefined();

		now++;
		const reused = await writer.reserveSteer("reused", "second body");
		const reusedCorrelation = { commandId: reused.result.commandId, turnId: reused.result.turnId };
		expect(reused.replay).toBe(false);

		// The same delayed refusal arriving after the clientRef was reused must not
		// settle the new execution as a definite pre-send rejection.
		expect(await writer.refuseSteer("reused", refusal, originalCorrelation)).toBeUndefined();
		expect(writer.lookupSteer("reused")).toMatchObject({ ...reusedCorrelation, status: "uncertain" });
		expect(store.snapshot().find(record => record.kind === "steer" && record.clientRef === "reused")).toMatchObject({
			...reusedCorrelation,
			status: "dispatching",
		});

		// A restart settles the new execution as uncertain, never as the stale rejection.
		await store.transact(records => settleProcessRestart(records, 1_000));
		const reader = createKindAwareReconciliation({ store, now: () => 1_000 });
		await reader.hydrateFromStore();
		expect(reader.lookupSteer("reused")).toMatchObject({
			...reusedCorrelation,
			status: "uncertain",
			error: { code: "process_restart_uncertain" },
		});
	});

	test("retains live and settled steers until oldest-terminal-first capacity eviction", async () => {
		let now = 0;
		const reconciliation = createKindAwareReconciliation({ store: new MemoryStore(), now: () => now });
		await reconciliation.reserveSteer("live", "body");
		await reconciliation.reserveSteer("aged", "body-aged");
		await reconciliation.settleSteer("aged", "accepted");
		now += 24 * 60 * 60_000;
		expect(reconciliation.lookupSteer("aged")).toMatchObject({ status: "accepted" });
		for (let index = 0; index <= PROMPT_RECONCILIATION_TERMINAL_CAPACITY; index++) {
			await reconciliation.reserveSteer(`settled-${index}`, `body-${index}`);
			await reconciliation.settleSteer(`settled-${index}`, "accepted");
			now++;
		}
		expect(reconciliation.lookupSteer("live")).toMatchObject({ status: "uncertain" });
		expect(reconciliation.lookupSteer("aged")).toMatchObject({ status: "unknown" });
		expect(reconciliation.lookupSteer("settled-0")).toMatchObject({ status: "unknown" });
		expect(reconciliation.lookupSteer(`settled-${PROMPT_RECONCILIATION_TERMINAL_CAPACITY}`)).toMatchObject({
			status: "accepted",
		});
	});
});
