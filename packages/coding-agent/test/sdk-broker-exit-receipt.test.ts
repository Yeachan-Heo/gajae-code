import { describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Broker } from "../src/sdk/broker/broker";
import { reapDeadSessionRegistrations } from "../src/sdk/broker/lifecycle";
import type { SessionIndexEvent } from "../src/sdk/broker/session-index";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { runSdkSessionCli } from "../src/sdk/cli/session-cli";
import { SessionManager } from "../src/session/session-manager";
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
	input: {
		sessionId: string;
		hostIncarnation?: string;
		endpointGeneration?: number;
		pid?: number;
		endpointFileId?: string;
	},
): Promise<SessionIndexEvent> {
	return await index.append({
		type: "host_registered",
		sessionId: input.sessionId,
		locator: locatorFor(agentDir),
		endpointGeneration: input.endpointGeneration ?? 1,
		pid: input.pid ?? process.pid,
		...(input.hostIncarnation === undefined ? {} : { hostIncarnation: input.hostIncarnation }),
		...(input.endpointFileId === undefined ? {} : { endpointFileId: input.endpointFileId }),
	});
}

async function savedSessionFixture(prefix: string) {
	const root = await tempAgentDir(prefix);
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd, { recursive: true });
	const saved = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	await saved.ensureOnDisk();
	const sessionId = saved.getSessionId();
	const sessionPath = saved.getSessionFile();
	if (!sessionPath) throw new Error("Missing fixture transcript");
	await saved.close();
	const stateRoot = path.join(cwd, ".gjc", "state");
	return { agentDir, cwd, sessionId, sessionPath, locator: { cwd, worktreeRoot: null, stateRoot } };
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

	it("records a process_exited receipt for a dead terminal-uncertain host on query after restart", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-uncertain-query-");
		const sessionId = "uncertain-query-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, {
			sessionId,
			hostIncarnation: "host-a",
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		await index.append({
			type: "lifecycle_terminal",
			sessionId,
			locator: registration.locator,
			endpointGeneration: registration.endpointGeneration,
			pid: registration.pid,
			hostIncarnation: registration.hostIncarnation,
			terminalUncertain: true,
		});
		expect(await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" })).toEqual([]);
		expect(index.listSessionIdentities().find(session => session.endpointGeneration === 1)).toMatchObject({
			terminalUncertain: true,
			terminal: false,
		});

		// A fresh broker after restart proves the exact dead process and persists the
		// receipt without unregistering or relaxing the terminal-uncertain row.
		const broker = new Broker({ agentDir });
		const queried = await broker.handleRequest("session.exit_receipt", { sessionId, hostIncarnation: "host-a" });
		expect(queried).toMatchObject({
			ok: true,
			result: {
				receipt: {
					sessionId,
					hostIncarnation: "host-a",
					endpointGeneration: 1,
					reason: "process_exited",
				},
			},
		});
		const receipt = (queried as { result: { receipt: { receiptId: string } } }).result.receipt;
		expect(index.listSessionIdentities().find(row => row.endpointGeneration === 1)).toMatchObject({
			terminalUncertain: true,
			terminal: false,
		});

		const restarted = new Broker({ agentDir });
		expect(await restarted.handleRequest("session.exit_receipt", { sessionId, hostIncarnation: "host-a" })).toEqual({
			ok: true,
			result: { receipt: expect.objectContaining({ receiptId: receipt.receiptId }) },
		});
	});

	it("reaper records a process_exited receipt for a dead terminal-uncertain host without unregistering it", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-uncertain-reap-");
		const sessionId = "uncertain-reap-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, {
			sessionId,
			hostIncarnation: "host-a",
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		await index.append({
			type: "lifecycle_terminal",
			sessionId,
			locator: registration.locator,
			endpointGeneration: registration.endpointGeneration,
			pid: registration.pid,
			hostIncarnation: registration.hostIncarnation,
			terminalUncertain: true,
		});
		expect(await reapDeadSessionRegistrations({ index })).toEqual([]);
		const receipts = await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" });
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toMatchObject({
			sessionId,
			hostIncarnation: "host-a",
			endpointGeneration: 1,
			reason: "process_exited",
		});
		expect(index.listSessionIdentities().find(session => session.endpointGeneration === 1)).toMatchObject({
			terminalUncertain: true,
			terminal: false,
		});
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
		const deleted = await index.append({
			type: "session_deleted",
			sessionId,
			locator: registration.locator,
			endpointGeneration: registration.endpointGeneration,
			pid: registration.pid,
			hostIncarnation: registration.hostIncarnation,
		});
		const receipts = await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" });
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toMatchObject({
			reason: "session_deleted",
			source: "terminal_event",
			indexSeq: deleted.indexSeq,
		});
	});

	it("records one host receipt across close-then-delete and acknowledges it by host identity", async () => {
		const fixture = await savedSessionFixture("gjc-exit-receipt-close-delete-");
		const broker = new Broker({ agentDir: fixture.agentDir });
		await broker.start();
		try {
			const registration = await broker.index.append({
				type: "host_registered",
				sessionId: fixture.sessionId,
				locator: fixture.locator,
				endpointGeneration: 1,
				pid: 4_194_304,
				hostIncarnation: "host-a",
				endpointFileId: "endpoint-file-a",
			});
			expect(await broker.index.unregisterIfCurrent(registration, "process_exited")).toBe(true);
			const closed = await broker.index.listExitReceipts({
				sessionId: fixture.sessionId,
				hostIncarnation: "host-a",
			});
			expect(closed).toHaveLength(1);

			const deleted = await broker.handleRequest(
				"session.delete",
				{ sessionId: fixture.sessionId, sessionPath: fixture.sessionPath, cwd: fixture.cwd },
				"close-delete-key",
			);
			expect(deleted).toMatchObject({ ok: true, result: { sessionId: fixture.sessionId } });
			const events = (await fs.readFile(path.join(fixture.agentDir, "sdk", "sessions", "index.jsonl"), "utf8"))
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as { sessionId?: string; type?: string; endpointFileId?: string });
			expect(
				events.find(event => event.sessionId === fixture.sessionId && event.type === "session_deleted"),
			).toMatchObject({ endpointFileId: "endpoint-file-a" });

			const receipts = await broker.index.listExitReceipts({
				sessionId: fixture.sessionId,
				hostIncarnation: "host-a",
			});
			expect(receipts).toHaveLength(1);
			expect(receipts[0]).toMatchObject({
				receiptId: closed[0]!.receiptId,
				reason: "session_deleted",
				endpointFileId: "endpoint-file-a",
			});
			expect(
				await broker.handleRequest("session.exit_receipt", {
					sessionId: fixture.sessionId,
					hostIncarnation: "host-a",
				}),
			).toMatchObject({ ok: true, result: { receipt: { receiptId: closed[0]!.receiptId } } });
			expect(
				await broker.handleRequest("session.acknowledge_exit_receipt", {
					sessionId: fixture.sessionId,
					hostIncarnation: "host-a",
				}),
			).toEqual({ ok: true, result: { acknowledged: true } });
			expect(
				await broker.handleRequest("session.exit_receipt", {
					sessionId: fixture.sessionId,
					hostIncarnation: "host-a",
				}),
			).toEqual({ ok: true, result: { receipt: null } });
		} finally {
			await broker.stop();
		}
	});

	it("reconstructs legacy close-then-delete history with the registered endpointFileId", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-legacy-delete-");
		const sessionId = "legacy-delete-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, {
			sessionId,
			hostIncarnation: "host-a",
			endpointFileId: "endpoint-file-a",
		});
		expect(await index.unregisterIfCurrent(registration, "process_exited")).toBe(true);
		await index.append({
			type: "session_deleted",
			sessionId,
			locator: registration.locator,
			endpointGeneration: registration.endpointGeneration,
			pid: registration.pid,
			hostIncarnation: registration.hostIncarnation,
		});
		expect(await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" })).toHaveLength(1);

		await fs.rm(path.join(agentDir, "sdk", "sessions", "exit-receipts"), { recursive: true, force: true });
		const reopened = await new SessionIndex(agentDir).open();
		const receipts = await reopened.listExitReceipts({ sessionId, hostIncarnation: "host-a" });
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toMatchObject({ reason: "session_deleted", endpointFileId: "endpoint-file-a" });
		const broker = new Broker({ agentDir });
		expect(
			await broker.handleRequest("session.acknowledge_exit_receipt", {
				sessionId,
				hostIncarnation: "host-a",
			}),
		).toEqual({ ok: true, result: { acknowledged: true } });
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

	it("recovers missing receipts before compaction prunes terminal history", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-compact-recover-");
		const sessionId = "compacted-recover-session";
		const clock = Date.now() + 10_000;
		const policy = { clock: () => clock, maxAgeMs: 1000 };
		const index = await new SessionIndex(agentDir, policy).open();
		const registration = await registerHost(index, agentDir, { sessionId, hostIncarnation: "host-a" });
		await index.unregisterIfCurrent(registration);
		const original = await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" });
		expect(original).toHaveLength(1);
		const receiptsRoot = path.join(agentDir, "sdk", "sessions", "exit-receipts");
		const receiptFile = path.join(
			receiptsRoot,
			createHash("sha256").update(sessionId).digest("hex"),
			`${original[0]!.receiptId}.json`,
		);
		await fs.rm(receiptsRoot, { recursive: true, force: true });

		// The terminal row is past retention but not the newest row, so compaction
		// prunes it; reopen and compact without querying first.
		await registerHost(index, agentDir, { sessionId: "anchor-session", hostIncarnation: "host-b" });
		const reopened = await new SessionIndex(agentDir, policy).open();
		await reopened.compact();
		expect(reopened.listSessions().sessions.some(session => session.sessionId === sessionId)).toBe(false);
		await expect(fs.stat(receiptFile)).resolves.toBeDefined();
		expect(await reopened.acknowledgeExitReceipt({ sessionId, receiptId: original[0]!.receiptId })).toBe(true);
		expect(await reopened.listExitReceipts({ sessionId, hostIncarnation: "host-a" })).toEqual([]);
	});

	it.skipIf(process.platform === "win32")(
		"fsyncs the receipt directory hierarchy before compaction prunes recovery history",
		async () => {
			const agentDir = await tempAgentDir("gjc-exit-receipt-durable-dirs-");
			const sessionId = "durable-dir-session";
			const clock = Date.now() + 10_000;
			const policy = { clock: () => clock, maxAgeMs: 1000 };
			const index = await new SessionIndex(agentDir, policy).open();
			const registration = await registerHost(index, agentDir, { sessionId, hostIncarnation: "host-a" });
			await index.unregisterIfCurrent(registration);
			const original = await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" });
			expect(original).toHaveLength(1);

			const sessionsDir = path.join(agentDir, "sdk", "sessions");
			const receiptsRoot = path.join(sessionsDir, "exit-receipts");
			const sessionReceiptDir = path.join(receiptsRoot, createHash("sha256").update(sessionId).digest("hex"));
			const receiptFile = path.join(sessionReceiptDir, `${original[0]!.receiptId}.json`);
			await fs.rm(receiptsRoot, { recursive: true, force: true });
			await registerHost(index, agentDir, { sessionId: "anchor-session", hostIncarnation: "host-b" });
			const reopened = await new SessionIndex(agentDir, policy).open();

			const timeline: string[] = [];
			const watchedDirs = new Set([sessionsDir, receiptsRoot, sessionReceiptDir]);
			const realOpen = fs.open;
			const openSpy = spyOn(fs, "open").mockImplementation((async (target, flags, mode) => {
				const handle = await realOpen(target, flags, mode);
				const filePath = String(target);
				if (flags !== "r" || !watchedDirs.has(filePath)) return handle;
				return new Proxy(handle, {
					get(object, property) {
						if (property === "sync")
							return async () => {
								timeline.push(`sync:${filePath}`);
								await object.sync();
							};
						const value = Reflect.get(object, property);
						return typeof value === "function" ? value.bind(object) : value;
					},
				});
			}) as typeof fs.open);
			const realRename = fs.rename;
			const renameSpy = spyOn(fs, "rename").mockImplementation((async (oldPath, newPath) => {
				timeline.push(`rename:${String(newPath)}`);
				await realRename(oldPath, newPath);
			}) as typeof fs.rename);
			try {
				await reopened.compact();
			} finally {
				openSpy.mockRestore();
				renameSpy.mockRestore();
			}

			await expect(fs.stat(receiptFile)).resolves.toBeDefined();
			const exitReceiptSyncAt = timeline.indexOf(`sync:${receiptsRoot}`);
			const snapshotRenameAt = timeline.indexOf(`rename:${path.join(sessionsDir, "index.snapshot.json")}`);
			expect(timeline).toContain(`sync:${sessionReceiptDir}`);
			expect(timeline).toContain(`sync:${receiptsRoot}`);
			expect(timeline).toContain(`sync:${sessionsDir}`);
			expect(exitReceiptSyncAt).toBeGreaterThanOrEqual(0);
			expect(snapshotRenameAt).toBeGreaterThan(exitReceiptSyncAt);
		},
	);

	it("reconstructs missing receipt sidecars from retained terminal history on replay and query", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-recover-");
		const sessionId = "recovered-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, {
			sessionId,
			hostIncarnation: "host-a",
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		await index.append({
			type: "host_unregistered",
			sessionId,
			locator: registration.locator,
			endpointGeneration: registration.endpointGeneration,
			pid: registration.pid,
			hostIncarnation: registration.hostIncarnation,
			hostUnregisteredReason: "process_exited",
		});
		const original = await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" });
		expect(original).toHaveLength(1);
		const receiptsRoot = path.join(agentDir, "sdk", "sessions", "exit-receipts");
		await fs.rm(receiptsRoot, { recursive: true, force: true });

		// A replay followed by the query reconciles the missing sidecar from the
		// durable terminal event under the index lock.
		const reopened = await new SessionIndex(agentDir).open();
		const receiptFile = path.join(
			receiptsRoot,
			createHash("sha256").update(sessionId).digest("hex"),
			`${original[0]!.receiptId}.json`,
		);
		expect(await reopened.listExitReceipts({ sessionId, hostIncarnation: "host-a" })).toEqual(original);
		await expect(fs.stat(receiptFile)).resolves.toBeDefined();

		// An acknowledged tombstone survives a later replay untouched.
		expect(await reopened.acknowledgeExitReceipt({ sessionId, receiptId: original[0]!.receiptId })).toBe(true);
		await new SessionIndex(agentDir).open();
		expect(await reopened.listExitReceipts({ sessionId, hostIncarnation: "host-a" })).toEqual([]);

		// A fresh broker/index query also recovers before returning an empty result.
		await fs.rm(receiptsRoot, { recursive: true, force: true });
		const broker = new Broker({ agentDir });
		expect(
			await broker.handleRequest("session.exit_receipt", { sessionId, hostIncarnation: "host-a" }),
		).toMatchObject({
			ok: true,
			result: { receipt: { sessionId, hostIncarnation: "host-a", reason: "process_exited" } },
		});
	});

	it("reconciles a stale unacknowledged sidecar to the latest terminal event provenance", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-stale-provenance-");
		const sessionId = "stale-provenance-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, {
			sessionId,
			hostIncarnation: "host-a",
			endpointGeneration: 1,
			pid: 4_194_304,
			endpointFileId: "endpoint-file-a",
		});
		expect(await index.unregisterIfCurrent(registration, "process_exited")).toBe(true);
		const stale = (await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" }))[0]!;
		expect(stale).toMatchObject({ source: "terminal_event", reason: "process_exited" });
		const deleted = await index.append({
			type: "session_deleted",
			sessionId,
			locator: registration.locator,
			endpointGeneration: registration.endpointGeneration,
			pid: registration.pid,
			hostIncarnation: registration.hostIncarnation,
		});
		const latest = (await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" }))[0]!;
		expect(latest).toMatchObject({
			receiptId: stale.receiptId,
			source: "terminal_event",
			reason: "session_deleted",
			indexSeq: deleted.indexSeq,
		});
		expect(deleted.indexSeq).toBeGreaterThan(stale.indexSeq!);

		// Simulate a crash after the newer terminal event reached the durable index
		// but before its sidecar replaced the earlier unacknowledged receipt.
		const receiptFile = path.join(
			agentDir,
			"sdk",
			"sessions",
			"exit-receipts",
			createHash("sha256").update(sessionId).digest("hex"),
			`${stale.receiptId}.json`,
		);
		await fs.writeFile(receiptFile, `${JSON.stringify(stale)}\n`);
		const broker = new Broker({ agentDir });
		expect(
			await broker.handleRequest("session.exit_receipt", { sessionId, hostIncarnation: "host-a" }),
		).toMatchObject({
			ok: true,
			result: {
				receipt: {
					receiptId: stale.receiptId,
					source: "terminal_event",
					reason: "session_deleted",
					indexSeq: deleted.indexSeq,
				},
			},
		});
	});

	it("preserves an acknowledged receipt tombstone while reconciling a newer terminal event", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-stale-tombstone-");
		const sessionId = "stale-tombstone-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, {
			sessionId,
			hostIncarnation: "host-a",
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		expect(await index.unregisterIfCurrent(registration, "process_exited")).toBe(true);
		const stale = (await index.listExitReceipts({ sessionId, hostIncarnation: "host-a" }))[0]!;
		await index.append({
			type: "session_deleted",
			sessionId,
			locator: registration.locator,
			endpointGeneration: registration.endpointGeneration,
			pid: registration.pid,
			hostIncarnation: registration.hostIncarnation,
		});
		const receiptFile = path.join(
			agentDir,
			"sdk",
			"sessions",
			"exit-receipts",
			createHash("sha256").update(sessionId).digest("hex"),
			`${stale.receiptId}.json`,
		);
		const acknowledgedAt = 12_345;
		await fs.writeFile(receiptFile, `${JSON.stringify({ ...stale, acknowledgedAt })}\n`);

		const reopened = await new SessionIndex(agentDir).open();
		expect(await reopened.listExitReceipts({ sessionId, hostIncarnation: "host-a" })).toEqual([]);
		const persisted = JSON.parse(await fs.readFile(receiptFile, "utf8")) as Record<string, unknown>;
		expect(persisted).toMatchObject({ acknowledgedAt, reason: "process_exited", indexSeq: stale.indexSeq });
	});

	it("marks synthetic process-exit receipts with process_exit provenance and no global indexSeq", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-synthetic-provenance-");
		const sessionId = "synthetic-provenance-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, {
			sessionId,
			hostIncarnation: "host-uncertain",
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		await index.append({
			type: "lifecycle_terminal",
			sessionId,
			locator: registration.locator,
			endpointGeneration: registration.endpointGeneration,
			pid: registration.pid,
			hostIncarnation: registration.hostIncarnation,
			terminalUncertain: true,
		});
		// Advance the global index watermark with unrelated activity after the dead
		// host's last event so a synthetic receipt cannot borrow that sequence.
		const anchor = await registerHost(index, agentDir, {
			sessionId: "unrelated-anchor-session",
			hostIncarnation: "anchor-host",
			endpointGeneration: 1,
			pid: process.pid,
		});
		expect(anchor.indexSeq).toBeGreaterThan(0);
		const broker = new Broker({ agentDir });
		const queried = await broker.handleRequest("session.exit_receipt", {
			sessionId,
			hostIncarnation: "host-uncertain",
		});
		const receipt = (queried as { result: { receipt: Record<string, unknown> } }).result.receipt;
		expect(receipt).toMatchObject({
			sessionId,
			hostIncarnation: "host-uncertain",
			source: "process_exit",
			reason: "process_exited",
		});
		expect(receipt).not.toHaveProperty("indexSeq");
	});

	it("reconstructs receipts from base-format terminal history without incarnation fields", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-base-format-");
		const sessionId = "base-format-session";
		const index = await new SessionIndex(agentDir).open();
		await index.append({
			type: "host_registered",
			sessionId,
			locator: locatorFor(agentDir),
			endpointGeneration: 2,
			pid: 4_194_304,
		});
		await index.append({
			type: "session_closed",
			sessionId,
			locator: locatorFor(agentDir),
			endpointGeneration: 2,
			pid: 4_194_304,
		});
		await fs.rm(path.join(agentDir, "sdk", "sessions", "exit-receipts"), { recursive: true, force: true });
		const reopened = await new SessionIndex(agentDir).open();
		const receipts = await reopened.listExitReceipts({ sessionId });
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toMatchObject({
			sessionId,
			endpointGeneration: 2,
			pid: 4_194_304,
			reason: "session_closed",
		});
	});

	it("rejects an ambiguous acknowledgement without clearing either incarnation", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-ambiguous-");
		const sessionId = "ambiguous-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		for (const endpointGeneration of [1, 2]) {
			const registration = await registerHost(index, agentDir, {
				sessionId,
				hostIncarnation: `host-${endpointGeneration}`,
				endpointGeneration,
				pid: 4_194_304,
			});
			await index.unregisterIfCurrent(registration, "process_exited");
		}
		const broker = new Broker({ agentDir });
		const listed = await broker.handleRequest("session.exit_receipt", { sessionId });
		expect(listed).toMatchObject({ ok: true, result: { receipt: { receiptId: expect.any(String) } } });
		// Query both through direct index listing so both remain unacknowledged.
		expect(await index.listExitReceipts({ sessionId })).toHaveLength(2);

		await expect(
			broker.handleRequest("session.acknowledge_exit_receipt", { sessionId, pid: 4_194_304 }),
		).resolves.toMatchObject({ ok: false, error: { code: "invalid_input" } });
		expect(await index.listExitReceipts({ sessionId })).toHaveLength(2);

		const one = (await index.listExitReceipts({ sessionId, endpointGeneration: 1 }))[0]!;
		expect(await index.acknowledgeExitReceipt({ sessionId, receiptId: one.receiptId })).toBe(true);
		expect(await index.listExitReceipts({ sessionId })).toHaveLength(1);
	});

	it("acknowledges a unique stateRoot-only receipt filter", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-state-root-ack-");
		const sessionId = "state-root-ack-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, { sessionId, hostIncarnation: "host-a" });
		await index.unregisterIfCurrent(registration, "process_exited");
		const broker = new Broker({ agentDir });
		expect(
			await broker.handleRequest("session.acknowledge_exit_receipt", {
				sessionId,
				stateRoot: locatorFor(agentDir).stateRoot,
			}),
		).toEqual({ ok: true, result: { acknowledged: true } });
		expect(await index.listExitReceipts({ sessionId })).toEqual([]);
	});

	it("rejects a generation-only acknowledgement shared by two state roots", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-generation-ambiguous-");
		const sessionId = "shared-generation-session";
		const index = await new SessionIndex(agentDir).open();
		for (const name of ["root-a", "root-b"]) {
			const locator = { ...locatorFor(agentDir), stateRoot: path.join(agentDir, name) };
			const registration = await index.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration: 0,
				pid: 4_194_304,
				hostIncarnation: name,
			});
			await index.unregisterIfCurrent(registration, "process_exited");
		}
		expect(await index.listExitReceipts({ sessionId })).toHaveLength(2);
		const broker = new Broker({ agentDir });
		await expect(
			broker.handleRequest("session.acknowledge_exit_receipt", { sessionId, endpointGeneration: 0 }),
		).resolves.toMatchObject({ ok: false, error: { code: "invalid_input" } });
		expect(await index.listExitReceipts({ sessionId })).toHaveLength(2);
	});

	it("records a receipt for a dead superseded generation without changing current authority", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-superseded-");
		const sessionId = "superseded-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		const deadHistorical = await registerHost(index, agentDir, {
			sessionId,
			hostIncarnation: "host-old",
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		await registerHost(index, agentDir, {
			sessionId,
			endpointGeneration: 2,
			pid: process.pid,
		});
		expect(deadHistorical.endpointGeneration).toBe(1);

		const broker = new Broker({ agentDir });
		expect(
			await broker.handleRequest("session.exit_receipt", {
				sessionId,
				endpointGeneration: 1,
				hostIncarnation: "host-old",
			}),
		).toMatchObject({
			ok: true,
			result: { receipt: { sessionId, endpointGeneration: 1, reason: "process_exited" } },
		});
		// Current authority is untouched and still fenced as non-terminal.
		expect(index.listSessions().sessions.find(session => session.sessionId === sessionId)).toMatchObject({
			endpointGeneration: 2,
			terminal: false,
		});
		const current = index.listSessionIdentities().find(session => session.endpointGeneration === 2);
		expect(current).toBeDefined();
		expect(await index.recordDeadHistoricalIdentityReceipt(current!)).toBe(false);
		expect(await index.listExitReceipts({ sessionId, endpointGeneration: 2 })).toEqual([]);
	});

	it("reaper records a receipt for a dead superseded generation without unregistering it", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-superseded-reap-");
		const sessionId = "superseded-reap-session";
		const index = await new SessionIndex(agentDir).open();
		await registerHost(index, agentDir, {
			sessionId,
			hostIncarnation: "host-old",
			endpointGeneration: 1,
			pid: 4_194_304,
		});
		await registerHost(index, agentDir, {
			sessionId,
			endpointGeneration: 2,
			pid: process.pid,
		});
		await reapDeadSessionRegistrations({ index });
		const receipts = await index.listExitReceipts({ sessionId, endpointGeneration: 1 });
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toMatchObject({
			sessionId,
			endpointGeneration: 1,
			source: "process_exit",
			reason: "process_exited",
		});
		expect(receipts[0]).not.toHaveProperty("indexSeq");
	});

	it("advances the capped terminal-uncertain sweep past receipts it already materialized", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-uncertain-progress-");
		const index = await new SessionIndex(agentDir).open();
		const deadPid = 4_194_304;
		for (let i = 0; i < 5; i++) {
			const sessionId = `uncertain-progress-${i}`;
			const registration = await registerHost(index, agentDir, {
				sessionId,
				hostIncarnation: `host-${i}`,
				endpointGeneration: 1,
				pid: deadPid,
			});
			await index.append({
				type: "lifecycle_terminal",
				sessionId,
				locator: registration.locator,
				endpointGeneration: registration.endpointGeneration,
				pid: registration.pid,
				hostIncarnation: registration.hostIncarnation,
				terminalUncertain: true,
			});
		}
		const receiptedSessions = async (): Promise<string[]> => {
			const ids: string[] = [];
			for (let i = 0; i < 5; i++) {
				const sessionId = `uncertain-progress-${i}`;
				if ((await index.listExitReceipts({ sessionId })).length > 0) ids.push(sessionId);
			}
			return ids;
		};

		await reapDeadSessionRegistrations({ index }, 2);
		expect(await receiptedSessions()).toHaveLength(2);
		await reapDeadSessionRegistrations({ index }, 2);
		expect(await receiptedSessions()).toHaveLength(4);
		await reapDeadSessionRegistrations({ index }, 2);
		expect(await receiptedSessions()).toHaveLength(5);
	});

	it("applies one shared per-sweep cap across uncertain receipts and ordinary reaps", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-mixed-cap-");
		const index = await new SessionIndex(agentDir).open();
		const deadPid = 4_194_304;
		const uncertainIds: string[] = [];
		const ordinaryIds: string[] = [];
		for (let i = 0; i < 3; i++) {
			const sessionId = `mixed-uncertain-${i}`;
			uncertainIds.push(sessionId);
			const registration = await registerHost(index, agentDir, {
				sessionId,
				hostIncarnation: `uncertain-host-${i}`,
				endpointGeneration: 1,
				pid: deadPid,
			});
			await index.append({
				type: "lifecycle_terminal",
				sessionId,
				locator: registration.locator,
				endpointGeneration: registration.endpointGeneration,
				pid: registration.pid,
				hostIncarnation: registration.hostIncarnation,
				terminalUncertain: true,
			});
		}
		for (let i = 0; i < 3; i++) {
			const sessionId = `mixed-ordinary-${i}`;
			ordinaryIds.push(sessionId);
			await registerHost(index, agentDir, {
				sessionId,
				hostIncarnation: `ordinary-host-${i}`,
				endpointGeneration: 1,
				pid: deadPid,
			});
		}
		const receiptedCount = async (): Promise<number> => {
			let count = 0;
			for (const sessionId of [...uncertainIds, ...ordinaryIds]) {
				count += (await index.listExitReceipts({ sessionId })).length;
			}
			return count;
		};

		const first = await reapDeadSessionRegistrations({ index }, 2);
		expect(first).toHaveLength(0);
		expect(await receiptedCount()).toBe(2);
		const second = await reapDeadSessionRegistrations({ index }, 2);
		expect(second).toHaveLength(1);
		expect(await receiptedCount()).toBe(4);
		const third = await reapDeadSessionRegistrations({ index }, 2);
		expect(third).toHaveLength(2);
		expect(await receiptedCount()).toBe(6);
	});

	it("exposes both receipt operations through the raw global CLI route", async () => {
		const agentDir = await tempAgentDir("gjc-exit-receipt-cli-");
		const sessionId = "cli-receipt-session";
		const index = await new SessionIndex(agentDir).open();
		const registration = await registerHost(index, agentDir, { sessionId, hostIncarnation: "host-a" });
		await index.unregisterIfCurrent(registration);
		const broker = new Broker({ agentDir });
		await broker.start();
		try {
			const outputs: unknown[] = [];
			await runSdkSessionCli(
				{
					action: "raw",
					rawAction: "global",
					operation: "session.exit_receipt",
					agentDir,
					jsonInput: JSON.stringify({ sessionId, hostIncarnation: "host-a" }),
				},
				value => outputs.push(value),
			);
			const receipt = (outputs.at(-1) as { result: { receipt: { receiptId: string; reason: string } } }).result
				.receipt;
			expect(receipt).toMatchObject({ sessionId, hostIncarnation: "host-a", reason: "host_unregistered" });

			await runSdkSessionCli(
				{
					action: "raw",
					rawAction: "global",
					operation: "session.acknowledge_exit_receipt",
					agentDir,
					jsonInput: JSON.stringify({ sessionId, receiptId: receipt.receiptId }),
				},
				value => outputs.push(value),
			);
			expect(outputs.at(-1)).toMatchObject({ ok: true, result: { acknowledged: true } });
		} finally {
			await broker.stop();
		}
	});
});
