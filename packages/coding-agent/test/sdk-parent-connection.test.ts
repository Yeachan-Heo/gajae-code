import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Broker } from "../src/sdk/broker/broker";
import * as ensure from "../src/sdk/broker/ensure";
import {
	createParentCapabilityGrant,
	type ParentCapabilityChallenge,
	type ParentCapabilityGrant,
} from "../src/sdk/broker/parent-capability";
import type { BrokerConnectionIdentity, ParentConnectionLease } from "../src/sdk/broker/parent-connections";
import type { IndexedSession } from "../src/sdk/broker/session-index";
import { SdkClient, SdkClientError } from "../src/sdk/client/client";
import * as discovery from "../src/sdk/client/discovery";
import { PersistentParentBrokerConnection } from "../src/sdk/lifecycle/parent-connection";
import { bindSessionSubsessions, sessionSubsessions } from "../src/sdk/subsession-bootstrap";
import {
	readSubsessionLinks,
	SPAWN_RELATION_VERSION,
	type SpawnRelationV1,
	SUBSESSION_LINK_CUSTOM_TYPE,
} from "../src/sdk/subsession-relation";
import { type SubsessionChild, SubsessionService } from "../src/sdk/subsession-service";
import { SessionManager, SessionNearLimitAppendError } from "../src/session/session-manager";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const temporary = trackTempDirs();

async function fixture() {
	const root = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-connection-"));
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd);
	const grant = await createParentCapabilityGrant("parent", cwd);
	const input = { ownerSessionId: "parent", epoch: grant.epoch, capability: grant.capability, cwd };
	let verify = (challenge: ParentCapabilityChallenge) => grant.verify(challenge);
	const host = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (new URL(request.url).searchParams.get("token") !== "private-host-token")
				return new Response(null, { status: 401 });
			if (server.upgrade(request)) return;
			return new Response(null, { status: 400 });
		},
		websocket: {
			open(socket) {
				socket.send(
					JSON.stringify({ type: "hello", protocolVersion: 3, capabilities: ["parent_capability_verify_v1"] }),
				);
			},
			async message(socket, data) {
				const frame = JSON.parse(String(data));
				if (frame.type !== "parent_capability_verify") return;
				socket.send(
					JSON.stringify({ type: "parent_capability_verify_result", id: frame.id, ...(await verify(frame)) }),
				);
			},
		},
	});
	const stateRoot = path.join(root, "state");
	const endpointPath = path.join(stateRoot, "sdk", "parent.json");
	await Bun.write(
		endpointPath,
		JSON.stringify({
			sessionId: "parent",
			pid: process.pid,
			token: "private-host-token",
			url: `ws://127.0.0.1:${host.port}`,
		}),
	);
	const stat = await fs.stat(endpointPath);
	const row: IndexedSession = {
		sessionId: "parent",
		locator: { cwd, stateRoot, worktreeRoot: null },
		endpointGeneration: 1,
		pid: process.pid,
		processIncarnation: "parent-incarnation",
		endpointMtimeMs: stat.mtimeMs,
		endpointFileId: `${stat.dev}:${stat.ino}`,
		live: true,
		indexSeq: 1,
		identityProvenance: "composite",
		ambiguous: false,
		terminal: false,
	};
	const broker = new Broker({ agentDir: root });
	await broker.start();
	const refresh = spyOn(broker.index, "refresh").mockResolvedValue(undefined);
	const list = spyOn(broker.index, "listSessionIdentities").mockReturnValue([row]);
	const enrolled: { connection: BrokerConnectionIdentity; lease: ParentConnectionLease }[] = [];
	const original = broker.parentConnections.enroll.bind(broker.parentConnections);
	const enroll = spyOn(broker.parentConnections, "enroll").mockImplementation(async (connection, input, verifier) => {
		const lease = await original(connection, input, verifier);
		enrolled.push({ connection: connection!, lease });
		return lease;
	});
	const clients: SdkClient[] = [];
	return {
		root,
		cwd,
		broker,
		grant,
		input,
		enrolled,
		setVerify(next: typeof verify) {
			verify = next;
		},
		async client() {
			const discovery = broker.discovery!;
			const client = await SdkClient.connect(discovery.url, discovery.token, { reconnectAttempts: 0 });
			clients.push(client);
			return client;
		},
		async dispose() {
			await Promise.all(clients.map(client => client.close()));
			await broker.stop();
			host.stop(true);
			grant.revoke();
			enroll.mockRestore();
			refresh.mockRestore();
			list.mockRestore();
		},
	};
}

describe("persistent parent Broker connection", () => {
	it("uses socket identity, rejects foreign/reconnected requests and payload/caller spoofing", async () => {
		const f = await fixture();
		try {
			const owner = await f.client();
			const stranger = await f.client();
			const observed: unknown[] = [];
			owner.onFrame(frame => observed.push(frame));
			expect(await owner.global("subsession.enroll", f.input)).toMatchObject({
				ok: true,
				result: { enrolled: true },
			});
			expect(observed).toEqual([]);
			const { connection, lease } = f.enrolled[0]!;
			const installed: string[] = [];
			await lease.install(
				connection,
				async () => "owned-context",
				value => {
					installed.push(value);
				},
			);
			await expect(
				lease.install(
					{},
					async () => "foreign-context",
					value => {
						installed.push(value);
					},
				),
			).rejects.toThrow("not owned");
			expect(installed).toEqual(["owned-context"]);
			await expect(stranger.global("subsession.enroll", f.input)).rejects.toMatchObject({ code: "not_owned" });
			await expect(
				stranger.global("subsession.enroll", { ...f.input, connectionId: connection }),
			).rejects.toMatchObject({ code: "invalid_input" });
			await expect(
				stranger.request({
					type: "broker_request",
					operation: "subsession.enroll",
					input: f.input,
					connectionId: connection,
				}),
			).rejects.toMatchObject({ code: "not_owned" });
			expect(await f.broker.handleRequest("subsession.enroll", f.input, undefined, {})).toMatchObject({
				ok: false,
				error: { code: "not_owned" },
			});
			expect(await f.broker.handleRequest("subsession.enroll", f.input)).toMatchObject({
				ok: false,
				error: { code: "not_owned" },
			});
			const revoked = Promise.withResolvers<void>();
			lease.signal.addEventListener("abort", () => revoked.resolve(), { once: true });
			await owner.close();
			await revoked.promise;
			const reconnected = await f.client();
			await expect(reconnected.global("subsession.enroll", f.input)).rejects.toMatchObject({ code: "not_owned" });
			expect(lease.signal.aborted).toBe(true);
		} finally {
			await f.dispose();
		}
	});

	it("denies enrollment whose live host challenge finishes after the socket drops", async () => {
		const f = await fixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			f.setVerify(async challenge => {
				entered.resolve();
				await release.promise;
				return f.grant.verify(challenge);
			});
			const client = await f.client();
			const pending = client.global("subsession.enroll", f.input).catch(error => error);
			await entered.promise;
			await client.close();
			release.resolve();
			expect(await pending).toMatchObject({ code: "uncertain_after_send" });
			// A status response is not a completion barrier for the earlier async challenge.
			await f.broker.stop();
			expect(f.enrolled).toEqual([]);
		} finally {
			release.resolve();
			await f.dispose();
		}
	});

	for (const [scenario, stage, fail] of [
		[
			"startup failure",
			"ensure",
			() => spyOn(ensure, "ensureBroker").mockRejectedValueOnce(new Error("private path")),
		],
		["missing record", "discovery", () => spyOn(discovery, "readSdkBrokerDiscovery").mockResolvedValueOnce(null)],
		[
			"connect failure",
			"socket",
			() => spyOn(SdkClient.prototype, "connect").mockRejectedValueOnce(new Error("private URL")),
		],
		[
			"request failure",
			"request",
			() => spyOn(SdkClient.prototype, "global").mockRejectedValueOnce(new Error("private payload")),
		],
		[
			"disconnect after send",
			"socket",
			() =>
				spyOn(SdkClient.prototype, "global").mockRejectedValueOnce(
					new SdkClientError("uncertain_after_send", "private request"),
				),
		],
		[
			"denied enrollment",
			"broker-rejection",
			() =>
				spyOn(SdkClient.prototype, "global").mockRejectedValueOnce(
					new SdkClientError("not_owned", "private message", { token: "private token" }),
				),
		],
	] as const) {
		it(`reports only the enrollment stage (${stage}) on ${scenario}`, async () => {
			const f = await fixture();
			const connection = new PersistentParentBrokerConnection(f.root, "parent", f.cwd, f.grant);
			const failure = fail();
			try {
				await expect(connection.connect()).rejects.toMatchObject({
					message: `Parent broker connection enrollment failed (${stage}).`,
				});
				expect(() => f.grant.capability).toThrow("revoked");
				await expect(connection.connect()).rejects.toThrow("revoked");
			} finally {
				failure.mockRestore();
				await connection.close();
				await f.dispose();
			}
		});
	}

	for (const reply of [
		null,
		{ ok: false, error: { code: "not_owned" } },
		{ result: { enrolled: true } },
		{ ok: true, enrolled: true },
		{ ok: true, result: { enrolled: false } },
		{ ok: true, result: { enrolled: "true" } },
	]) {
		it(`revokes the connection on a fulfilled but invalid enrollment: ${JSON.stringify(reply)}`, async () => {
			const f = await fixture();
			const connection = new PersistentParentBrokerConnection(f.root, "parent", f.cwd, f.grant);
			const request = spyOn(SdkClient.prototype, "global").mockResolvedValueOnce(reply);
			try {
				const stage = reply?.ok === false ? "broker-rejection" : "confirmation";
				await expect(connection.connect()).rejects.toMatchObject({
					message: `Parent broker connection enrollment failed (${stage}).`,
				});
				expect(() => connection.assertCurrent()).toThrow("revoked");
				expect(() => f.grant.capability).toThrow("revoked");
				await expect(connection.connect()).rejects.toThrow("revoked");
				expect(request).toHaveBeenCalledTimes(1);
			} finally {
				request.mockRestore();
				await connection.close();
				await f.dispose();
			}
		});
	}

	it("service enrolls once before spawn, retains the socket through children, and revokes on disposal", async () => {
		const f = await fixture();
		const connection = new PersistentParentBrokerConnection(f.root, "parent", f.cwd, f.grant);
		const closes: string[] = [];
		const service = new SubsessionService(
			{
				async spawn(input) {
					expect(f.enrolled).toHaveLength(1);
					expect(f.enrolled[0]!.lease.signal.aborted).toBe(false);
					const child: SubsessionChild = {
						sessionId: input.requestKey,
						cwd: f.cwd,
						transcriptRef: `session:${input.requestKey}`,
						initialTurn: { clientRef: "seed", commandId: "command", turnId: "turn" },
						async prompt() {
							throw new Error("Not part of this transport test");
						},
						async steer() {
							throw new Error("Not part of this transport test");
						},
						async result() {
							return { status: "terminal_ok" };
						},
						async read() {
							return { entries: [], truncated: false, retentionGap: false };
						},
						subscribe() {
							throw new Error("Not part of this transport test");
						},
						async cancelTurn() {
							throw new Error("Not part of this transport test");
						},
						async close() {
							expect(f.enrolled[0]!.lease.signal.aborted).toBe(false);
							closes.push(input.requestKey);
							return "closed";
						},
					};
					return child;
				},
			},
			connection,
			{ allowPersistedChildren: true },
		);
		try {
			await Promise.all([
				service.spawn({ requestKey: "one", prompt: "one" }),
				service.spawn({ requestKey: "two", prompt: "two" }),
			]);
			const { lease } = f.enrolled[0]!;
			const revoked = Promise.withResolvers<void>();
			lease.signal.addEventListener("abort", () => revoked.resolve(), { once: true });
			expect(lease.signal.aborted).toBe(false);
			await service.dispose();
			await revoked.promise;
			expect(closes.sort()).toEqual(["one", "two"]);
			expect(() => f.grant.capability).toThrow("revoked");
			await expect(connection.connect()).rejects.toThrow("revoked");
		} finally {
			await service.dispose();
			await f.dispose();
		}
	});

	it("server drop immediately revokes the local grant and never reconnects", async () => {
		const f = await fixture();
		const connection = new PersistentParentBrokerConnection(f.root, "parent", f.cwd, f.grant);
		const revoked = Promise.withResolvers<void>();
		const original = f.grant.revoke.bind(f.grant);
		const revoke = spyOn(f.grant, "revoke").mockImplementation(() => {
			original();
			revoked.resolve();
		});
		try {
			await connection.connect();
			f.broker.parentConnections.close(f.enrolled[0]!.connection);
			await revoked.promise;
			expect(() => connection.assertCurrent()).toThrow("revoked");
			expect(() => f.grant.capability).toThrow("revoked");
			await expect(connection.connect()).rejects.toThrow("revoked");
			expect(f.enrolled).toHaveLength(1);
		} finally {
			await connection.close();
			revoke.mockRestore();
			await f.dispose();
		}
	});

	it("a fresh grant replaces the socket and revokes the old local enrollment", async () => {
		const f = await fixture();
		const old = new PersistentParentBrokerConnection(f.root, "parent", f.cwd, f.grant);
		const nextGrant = await createParentCapabilityGrant("parent", f.cwd);
		const next = new PersistentParentBrokerConnection(f.root, "parent", f.cwd, nextGrant);
		const revoked = Promise.withResolvers<void>();
		const original = f.grant.revoke.bind(f.grant);
		const revoke = spyOn(f.grant, "revoke").mockImplementation(() => {
			original();
			revoked.resolve();
		});
		try {
			await old.connect();
			f.setVerify(input => nextGrant.verify(input));
			await next.connect();
			await revoked.promise;
			expect(f.enrolled[0]!.lease.signal.aborted).toBe(true);
			expect(f.enrolled[1]!.lease.signal.aborted).toBe(false);
			expect(f.enrolled[0]!.connection).not.toBe(f.enrolled[1]!.connection);
			expect(() => f.grant.capability).toThrow("revoked");
			await expect(old.connect()).rejects.toThrow("revoked");
		} finally {
			await old.close();
			await next.close();
			revoke.mockRestore();
			await f.dispose();
		}
	});

	it("reconciles a durable relation through a fresh service and grant after Broker loss", async () => {
		const f = await fixture();
		const parent = SessionManager.create(
			f.root,
			SessionManager.explicitDestination(path.join(f.root, "parent-sessions")),
		);
		const parentId = spyOn(parent, "getSessionId").mockReturnValue("parent");
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		const durable: SpawnRelationV1 = {
			version: SPAWN_RELATION_VERSION,
			relationId: "relation-broker-child",
			childSessionId: "broker-child",
			parentSessionId: "parent",
			rootSessionId: "parent",
			label: "Broker child",
			createdAt: 1_000,
			workspace: { cwd: path.join(f.cwd, "child"), worktreeRoot: null },
		};
		let brokerRelations: { ok: true; result: { relations: { relation: SpawnRelationV1; closeState: string }[] } } = {
			ok: true,
			result: { relations: [] },
		};
		const relations = spyOn(PersistentParentBrokerConnection.prototype, "relations").mockImplementation(
			async () => brokerRelations,
		);
		const revoked = Promise.withResolvers<void>();
		const originalRevoke = f.grant.revoke.bind(f.grant);
		const revoke = spyOn(f.grant, "revoke").mockImplementation(() => {
			originalRevoke();
			revoked.resolve();
		});
		let activeGrant: ParentCapabilityGrant = f.grant;
		const fakeSession = {
			isDisposed: false,
			registerToolSessionTransitionCleanup: () => () => {},
		};
		const cleanup = bindSessionSubsessions(fakeSession as never, {
			agentDir: f.root,
			cwd: f.cwd,
			sessionManager: parent,
			allowPersistedChildren: true,
			grant: f.grant,
			jobs: { manager: {} as never, ownerId: "graph-recovery" },
			renewGrant: async () => await createParentCapabilityGrant("parent", f.cwd),
			activateGrant: grant => {
				activeGrant = grant;
				f.setVerify(input => activeGrant.verify(input));
				return true;
			},
		});
		try {
			const bound = sessionSubsessions(fakeSession as never);
			expect(bound).toBeDefined();
			expect(await bound!.loadRetainedChildren()).toEqual([]);
			expect(f.enrolled).toHaveLength(1);

			brokerRelations = { ok: true, result: { relations: [{ relation: durable, closeState: "closed" }] } };
			f.broker.parentConnections.close(f.enrolled[0]!.connection);
			await revoked.promise;
			expect(() => f.grant.capability).toThrow("revoked");

			const loaded = await bound!.loadRetainedChildren();
			expect(f.enrolled).toHaveLength(2);
			expect(f.enrolled[0]!.lease.signal.aborted).toBe(true);
			expect(f.enrolled[1]!.lease.signal.aborted).toBe(false);
			expect(f.enrolled[0]!.connection).not.toBe(f.enrolled[1]!.connection);
			expect(activeGrant).not.toBe(f.grant);
			expect(() => activeGrant.capability).not.toThrow();
			expect(loaded).toEqual([
				{
					sessionId: "broker-child",
					label: "Broker child",
					cwd: durable.workspace.cwd,
					hostState: "unavailable",
					relation: durable,
				},
			]);
			expect(readSubsessionLinks(parent.getEntries()).map(link => link.childSessionId)).toEqual(["broker-child"]);
			expect(bound!.knownChildLinks().map(link => link.sessionId)).toEqual(["broker-child"]);
		} finally {
			await cleanup();
			relations.mockRestore();
			scoped.mockRestore();
			inventory.mockRestore();
			parentId.mockRestore();
			revoke.mockRestore();
			await f.dispose();
		}
	});

	it("retries recovery when replacement enrollment fails before installing the service", async () => {
		const f = await fixture();
		const parent = SessionManager.create(
			f.root,
			SessionManager.explicitDestination(path.join(f.root, "parent-sessions")),
		);
		const parentId = spyOn(parent, "getSessionId").mockReturnValue("parent");
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		const durable: SpawnRelationV1 = {
			version: SPAWN_RELATION_VERSION,
			relationId: "relation-retry-enrollment",
			childSessionId: "retry-child",
			parentSessionId: "parent",
			rootSessionId: "parent",
			label: "Retry child",
			createdAt: 1_000,
			workspace: { cwd: path.join(f.cwd, "child"), worktreeRoot: null },
		};
		let brokerRelations: { ok: true; result: { relations: { relation: SpawnRelationV1; closeState: string }[] } } = {
			ok: true,
			result: { relations: [] },
		};
		const relations = spyOn(PersistentParentBrokerConnection.prototype, "relations").mockImplementation(
			async () => brokerRelations,
		);
		const revoked = Promise.withResolvers<void>();
		const originalRevoke = f.grant.revoke.bind(f.grant);
		const revoke = spyOn(f.grant, "revoke").mockImplementation(() => {
			originalRevoke();
			revoked.resolve();
		});
		let activeGrant: ParentCapabilityGrant = f.grant;
		let renewals = 0;
		const fakeSession = {
			isDisposed: false,
			registerToolSessionTransitionCleanup: () => () => {},
		};
		const cleanup = bindSessionSubsessions(fakeSession as never, {
			agentDir: f.root,
			cwd: f.cwd,
			sessionManager: parent,
			allowPersistedChildren: true,
			grant: f.grant,
			jobs: { manager: {} as never, ownerId: "graph-recovery-retry" },
			renewGrant: async () => {
				renewals += 1;
				return await createParentCapabilityGrant("parent", f.cwd);
			},
			activateGrant: grant => {
				activeGrant = grant;
				f.setVerify(input => activeGrant.verify(input));
				return true;
			},
		});
		try {
			const bound = sessionSubsessions(fakeSession as never);
			expect(bound).toBeDefined();
			expect(await bound!.loadRetainedChildren()).toEqual([]);
			expect(f.enrolled).toHaveLength(1);

			brokerRelations = { ok: true, result: { relations: [{ relation: durable, closeState: "closed" }] } };
			f.broker.parentConnections.close(f.enrolled[0]!.connection);
			await revoked.promise;

			const discoverySpy = spyOn(discovery, "readSdkBrokerDiscovery").mockResolvedValueOnce(null);
			try {
				expect(await bound!.loadRetainedChildren()).toEqual([]);
				expect(renewals).toBe(1);
				expect(f.enrolled).toHaveLength(1);
				expect(() => activeGrant.capability).toThrow("revoked");
			} finally {
				discoverySpy.mockRestore();
			}

			const loaded = await bound!.loadRetainedChildren();
			expect(renewals).toBe(2);
			expect(f.enrolled).toHaveLength(2);
			expect(activeGrant).not.toBe(f.grant);
			expect(() => activeGrant.capability).not.toThrow();
			expect(loaded).toEqual([
				{
					sessionId: "retry-child",
					label: "Retry child",
					cwd: durable.workspace.cwd,
					hostState: "unavailable",
					relation: durable,
				},
			]);
			expect(readSubsessionLinks(parent.getEntries()).map(link => link.childSessionId)).toEqual(["retry-child"]);
		} finally {
			await cleanup();
			relations.mockRestore();
			scoped.mockRestore();
			inventory.mockRestore();
			parentId.mockRestore();
			revoke.mockRestore();
			await f.dispose();
		}
	});

	it("does not append a retained subsession_link twice on reconciliation retry", async () => {
		const f = await fixture();
		const parent = SessionManager.create(
			f.root,
			SessionManager.explicitDestination(path.join(f.root, "parent-sessions")),
		);
		const parentId = spyOn(parent, "getSessionId").mockReturnValue("parent");
		const scoped = spyOn(SessionManager, "listManagedForResumePickerReadOnly").mockResolvedValue([]);
		const inventory = spyOn(SessionManager, "listAll").mockResolvedValue([]);
		const first: SpawnRelationV1 = {
			version: SPAWN_RELATION_VERSION,
			relationId: "relation-retained-first",
			childSessionId: "first-child",
			parentSessionId: "parent",
			rootSessionId: "parent",
			label: "First child",
			createdAt: 1_000,
			workspace: { cwd: path.join(f.cwd, "child"), worktreeRoot: null },
		};
		const retained: SpawnRelationV1 = {
			version: SPAWN_RELATION_VERSION,
			relationId: "relation-retained-second",
			childSessionId: "second-child",
			parentSessionId: "parent",
			rootSessionId: "parent",
			label: "Second child",
			createdAt: 2_000,
			workspace: { cwd: path.join(f.cwd, "child"), worktreeRoot: null },
		};
		let brokerRelations: { ok: true; result: { relations: { relation: SpawnRelationV1; closeState: string }[] } } = {
			ok: true,
			result: { relations: [{ relation: first, closeState: "closed" }] },
		};
		const relations = spyOn(PersistentParentBrokerConnection.prototype, "relations").mockImplementation(
			async () => brokerRelations,
		);
		const fakeSession = {
			isDisposed: false,
			registerToolSessionTransitionCleanup: () => () => {},
		};
		const cleanup = bindSessionSubsessions(fakeSession as never, {
			agentDir: f.root,
			cwd: f.cwd,
			sessionManager: parent,
			allowPersistedChildren: true,
			grant: f.grant,
			jobs: { manager: {} as never, ownerId: "retained-link-retry" },
			renewGrant: async () => await createParentCapabilityGrant("parent", f.cwd),
		});
		try {
			const bound = sessionSubsessions(fakeSession as never);
			expect(bound).toBeDefined();
			await bound!.loadRetainedChildren();
			expect(readSubsessionLinks(parent.getEntries()).map(link => link.relationId)).toEqual([first.relationId]);

			brokerRelations = {
				ok: true,
				result: {
					relations: [
						{ relation: first, closeState: "closed" },
						{ relation: retained, closeState: "closed" },
					],
				},
			};
			const originalAppend = parent.appendCustomEntry.bind(parent);
			let retainedFailures = 0;
			const appendSpy = spyOn(parent, "appendCustomEntry").mockImplementation((customType, data) => {
				const id = originalAppend(customType, data);
				if ((data as { relationId?: string } | undefined)?.relationId === retained.relationId) {
					retainedFailures += 1;
					if (retainedFailures === 1) {
						throw new SessionNearLimitAppendError({
							entryBytes: 1,
							liveBytes: 1,
							capBytes: 1,
							entryRetained: true,
						});
					}
				}
				return id;
			});
			try {
				await bound!.loadRetainedChildren();
				await bound!.loadRetainedChildren();
			} finally {
				appendSpy.mockRestore();
			}

			expect(retainedFailures).toBe(1);
			const retainedEntries = parent
				.getEntries()
				.filter(
					entry =>
						entry.type === "custom" &&
						entry.customType === SUBSESSION_LINK_CUSTOM_TYPE &&
						(entry.data as { relationId?: string } | undefined)?.relationId === retained.relationId,
				);
			expect(retainedEntries).toHaveLength(1);
		} finally {
			await cleanup();
			relations.mockRestore();
			scoped.mockRestore();
			inventory.mockRestore();
			parentId.mockRestore();
			await f.dispose();
		}
	});
});
