import { describe, expect, it } from "bun:test";
import path from "node:path";
import { Broker } from "../src/sdk/broker/broker";
import { reapDeadSessionRegistrations } from "../src/sdk/broker/lifecycle";
import type { SessionIndexEvent } from "../src/sdk/broker/session-index";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const trackedTemp = trackTempDirs();

async function tempAgentDir(prefix: string): Promise<string> {
	return await trackedTemp.mkdtemp(path.join(process.env.TMPDIR ?? "/tmp", prefix));
}

const locatorFor = (agentDir: string) => ({
	cwd: agentDir,
	worktreeRoot: null,
	stateRoot: path.join(agentDir, ".gjc", "state"),
});

async function registerHost(
	index: SessionIndex,
	agentDir: string,
	input: { sessionId: string; hostIncarnation: string; endpointGeneration?: number; pid?: number },
): Promise<SessionIndexEvent> {
	return await index.append({
		type: "host_registered",
		sessionId: input.sessionId,
		locator: locatorFor(agentDir),
		endpointGeneration: input.endpointGeneration ?? 1,
		pid: input.pid ?? process.pid,
		hostIncarnation: input.hostIncarnation,
	});
}

describe("durable session exit receipts", () => {
	it("records an identity-bound receipt on unregister that survives reopening", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-");
		const sessionId = "exit-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, { sessionId, hostIncarnation: "host-a" });
		expect(await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" })).toEqual([]);

		const before = Date.now();
		expect(await index.unregisterIfCurrent(registration, "detached_idle")).toBe(true);
		const receipts = await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" });
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toMatchObject({
			version: 1,
			sessionId,
			endpointGeneration: 1,
			pid: process.pid,
			hostIncarnation: "host-a",
			reason: "detached_idle",
			locator: locatorFor(agentDir),
		});
		expect(receipts[0]!.endedAt).toBeGreaterThanOrEqual(before);
		expect(receipts[0]!.endedAt).toBeLessThanOrEqual(Date.now());

		const reopened = await new SessionIndex(agentDir).open();
		expect(await reopened.listExitReceipts({ sessionId, hostIncarnation: "host-a" })).toEqual(receipts);
	});

	it("does not create a receipt for a merely stale or non-terminal registration", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-stale-");
		const sessionId = "still-running-session";
		const index = await new SessionIndex(agentDir, { clock: () => 1_000 });
		await index.append({
			type: "host_registered",
			sessionId,
			locator: locatorFor(agentDir),
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		expect(await index.listExitReceipts({ sessionId })).toEqual([]);
		expect(index.listSessions().sessions[0]).toMatchObject({ live: false, terminal: false });
		expect(await index.listExitReceipts({ sessionId })).toEqual([]);
	});

	it("serves receipts through broker operations across restarts and acknowledges them idempotently", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-broker-");
		const sessionId = "broker-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, { sessionId, hostIncarnation: "host-a" });
		await index.unregisterIfCurrent(registration);

		const broker = new Broker({ agentDir });
		const queried = await broker.handleRequest("session.exit_receipt", {
			sessionId,
			hostIncarnation: "host-a",
		});
		expect(queried).toMatchObject({
			ok: true,
			result: { receipt: { sessionId, hostIncarnation: "host-a", reason: "host_unregistered" } },
		});
		const receipt = (queried as { result: { receipt: { receiptId: string } } }).result.receipt;
		expect(
			await broker.handleRequest("session.exit_receipt", { sessionId, hostIncarnation: "host-b" }),
		).toMatchObject({ ok: true, result: { receipt: null } });
		expect(await broker.handleRequest("session.exit_receipt", { sessionId, endpointGeneration: 2 })).toMatchObject({
			ok: true,
			result: { receipt: null },
		});
		expect(await broker.handleRequest("session.acknowledge_exit_receipt", { sessionId })).toMatchObject({
			ok: false,
			error: { code: "invalid_input" },
		});

		expect(
			await broker.handleRequest("session.acknowledge_exit_receipt", {
				sessionId,
				hostIncarnation: "host-a",
			}),
		).toEqual({ ok: true, result: { acknowledged: true } });

		const restarted = new Broker({ agentDir });
		expect(await restarted.handleRequest("session.exit_receipt", { sessionId, hostIncarnation: "host-a" })).toEqual({
			ok: true,
			result: { receipt: null },
		});
		expect(
			await restarted.handleRequest("session.acknowledge_exit_receipt", {
				sessionId,
				receiptId: receipt.receiptId,
			}),
		).toEqual({ ok: true, result: { acknowledged: true } });
	});

	it("records process_exited when the broker reaps a dead host registration", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-reap-");
		const sessionId = "reaped-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		await index.append({
			type: "host_registered",
			sessionId,
			locator: locatorFor(agentDir),
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		expect(await reapDeadSessionRegistrations({ index })).toEqual([
			{ sessionId, pid: 4_194_304, endpointGeneration: 1 },
		]);
		const receipts = await index.listExitReceipts({ sessionId, endpointGeneration: 1 });
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toMatchObject({
			sessionId,
			pid: 4_194_304,
			endpointGeneration: 1,
			reason: "process_exited",
		});
	});

	it("proves an exact dead host exit on query without waiting for the periodic sweep", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-query-reap-");
		const sessionId = "query-reaped-session";
		const index = await new SessionIndex(agentDir).open();
		await index.append({
			type: "host_registered",
			sessionId,
			locator: locatorFor(agentDir),
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		const broker = new Broker({ agentDir });
		expect(await broker.handleRequest("session.exit_receipt", { sessionId, endpointGeneration: 1 })).toMatchObject({
			ok: true,
			result: { receipt: { sessionId, endpointGeneration: 1, reason: "process_exited" } },
		});
	});

	it("records receipts for direct terminal host events such as session deletion", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-delete-");
		const sessionId = "deleted-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, { sessionId, hostIncarnation: "host-a" });
		await index.append({
			type: "session_deleted",
			sessionId,
			locator: registration.locator,
			endpointGeneration: registration.endpointGeneration,
			pid: registration.pid,
			hostIncarnation: registration.hostIncarnation,
		});
		const receipts = await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" });
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toMatchObject({ reason: "session_deleted" });
	});

	it("keeps receipts through session index compaction", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-compact-");
		const sessionId = "compacted-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, { sessionId, hostIncarnation: "host-a" });
		await index.unregisterIfCurrent(registration);
		await index.snapshot();
		expect(await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" })).toHaveLength(1);
	});
});
