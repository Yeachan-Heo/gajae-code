import { describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Broker } from "../src/sdk/broker/broker";
import { readBrokerDiscovery } from "../src/sdk/broker/discovery";
import { getBrokerIdentityKey } from "../src/sdk/broker/identity";
import type { VerifiedParentHost } from "../src/sdk/broker/parent-capability";
import type { IndexedSession } from "../src/sdk/broker/session-index";
import { isSpawnAuthorityV1, SpawnAuthorityStore, type SpawnAuthorityV1 } from "../src/sdk/broker/spawn-authority";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const temporary = trackTempDirs();

function parentRow(): IndexedSession {
	return {
		sessionId: "parent-session",
		locator: { cwd: "/parent", stateRoot: "/parent/.gjc/state", worktreeRoot: null },
		endpointGeneration: 7,
		pid: 1234,
		processIncarnation: "parent-incarnation",
		live: true,
		indexSeq: 1,
		identityProvenance: "composite",
		ambiguous: false,
		terminal: false,
	};
}

async function fixture(
	bindChild = true,
	initialCloseState: SpawnAuthorityV1["closeState"] = "active",
	graceMs = 0,
	options: { skipStart?: boolean; beforeStart?: (broker: Broker) => void } = {},
) {
	const agentDir = await temporary.mkdtemp(path.join(os.tmpdir(), "gjc-parent-reaper-"));
	const key = await getBrokerIdentityKey(agentDir);
	const store = new SpawnAuthorityStore(agentDir, key);
	await store.open();
	const owner = await store.claimOrJoin("parent-claim", "b".repeat(64));
	if (owner.kind !== "owner") throw new Error("Expected a new claim");
	await store.persistTransition("parent-claim", {
		claimId: owner.claim.claimId,
		from: "prepared",
		to: "substrate_starting",
		childId: "child-session",
	});
	const at = owner.claim.updatedAt;
	const authority: SpawnAuthorityV1 = {
		version: 1,
		authorityId: "parent-authority",
		claimId: owner.claim.claimId,
		childId: "child-session",
		ownerSessionId: "parent-session",
		ownerKind: "parent",
		ownerEndpointGeneration: 7,
		ownerPid: 1234,
		ownerIncarnation: "parent-incarnation",
		ownerCwd: "/parent",
		ownerStateRoot: "/parent/.gjc/state",
		lifecycleIdentity: "parent-claim",
		substrateKind: "headless",
		providerIdentity: "test-provider",
		pid: 4321,
		processIncarnation: "child-incarnation",
		closeState: "active",
		createdAt: at,
		updatedAt: at,
	};
	await store.persistTransition("parent-claim", {
		claimId: owner.claim.claimId,
		from: "substrate_starting",
		to: "authority_active",
		childId: "child-session",
		authority,
	});
	await store.releaseOwner("parent-claim");
	if (initialCloseState !== "active")
		await store.persistAuthority("parent-claim", {
			...authority,
			closeState: initialCloseState,
			updatedAt: authority.updatedAt + 1,
		});
	let verdict: "verified" | "gone" = "verified";
	const closed: string[] = [];
	const broker = new Broker({
		agentDir,
		masterOrphanGraceMs: graceMs,
		spawnSubstrateProvider: {
			launch: async () => {
				throw new Error("The reaper must not launch a child");
			},
			verify: async () => verdict,
			resolveLifecycleOwner: async () => ({
				ok: true,
				owner: { pid: 4321, incarnation: "child-incarnation" },
			}),
			close: async proof => {
				closed.push(`${proof.pid}:${proof.processIncarnation}`);
				verdict = "gone";
				return { ok: true };
			},
		},
	});
	const rows: IndexedSession[] = [parentRow()];
	const listed = spyOn(broker.index, "listSessionIdentities").mockImplementation(() => rows);
	// Enroll the live parent lease before startup so these live-broker reaper tests
	// exercise an authority that the startup hard-restart fence would otherwise
	// close immediately. Production startup has no connection yet and therefore
	// always fences persisted parent-owned authorities.
	const connection = broker.parentConnections.open(() => broker.parentConnections.close(connection));
	const host: VerifiedParentHost = {
		ownerSessionId: "parent-session",
		ownerKind: "parent",
		ownerEndpointGeneration: 7,
		ownerPid: 1234,
		ownerIncarnation: "parent-incarnation",
		ownerCwd: "/parent",
		ownerStateRoot: "/parent/.gjc/state",
	};
	const enrollment = {
		ownerSessionId: host.ownerSessionId,
		epoch: "parent-epoch",
		capability: "fixture",
		cwd: "/parent",
	};
	const lease = await broker.parentConnections.enroll(connection, enrollment, async () => host);
	if (bindChild) broker.parentConnections.bindChild(connection, lease, authority.lifecycleIdentity);
	options.beforeStart?.(broker);
	if (!options.skipStart) await broker.start();
	return {
		broker,
		connection,
		lease,
		host,
		enrollment,
		rows,
		closed,
		authority,
		store,
		agentDir,
		async current() {
			const reopened = new SpawnAuthorityStore(agentDir, key);
			await reopened.open();
			return reopened.authority("parent-claim");
		},
		async dispose() {
			await broker.stop();
			listed.mockRestore();
		},
	};
}

describe("parent-owned spawn reaping", () => {
	it("refuses startup publication when the orphan reaper cannot refresh the session index", async () => {
		let refresh: ReturnType<typeof spyOn> | undefined;
		const f = await fixture(false, "active", 120_000, {
			skipStart: true,
			beforeStart: broker => {
				refresh = spyOn(broker.index, "refresh").mockRejectedValue(new Error("index lock unavailable"));
			},
		});
		try {
			await expect(f.broker.start()).rejects.toThrow(
				"could not refresh the session index to fence orphaned spawn authorities before publication",
			);
			expect(f.broker.ownsDiscovery).toBe(false);
			expect(f.broker.hasPublishedDiscovery).toBe(false);
			expect(await readBrokerDiscovery(f.agentDir)).toBeNull();
		} finally {
			refresh?.mockRestore();
			await f.dispose();
		}
	});

	it("closes an accepted parent-owned child during hard-restart startup before any reaper pass", async () => {
		const f = await fixture(false, "active", 120_000);
		try {
			expect(f.lease.signal.aborted).toBe(false);
			expect(f.closed).toEqual(["4321:child-incarnation"]);
			expect((await f.current())?.closeState).toBe("closed");
		} finally {
			await f.dispose();
		}
		const f2 = await fixture(true, "active", 120_000);
		try {
			// A pre-start live-bound enrollment models the steady-state owner path,
			// not a hard restart: the startup pass retains it.
			expect(f2.closed).toEqual([]);
			expect((await f2.current())?.closeState).toBe("active");
		} finally {
			await f2.dispose();
		}
	});

	it("a recovered durable child without its original connection is orphaned despite fresh enrollment", async () => {
		const f = await fixture(false);
		try {
			expect(f.lease.signal.aborted).toBe(false);
			await f.broker.reapSpawnOrphansOnce();
			await f.broker.reapSpawnOrphansOnce();
			expect(f.closed).toEqual(["4321:child-incarnation"]);
		} finally {
			await f.dispose();
		}
	});

	it("closes a parent-owned child immediately on lease loss without waiting the orphan grace", async () => {
		const f = await fixture(false, "active", 120_000);
		try {
			await f.broker.reapSpawnOrphansOnce();
			expect(f.closed).toEqual(["4321:child-incarnation"]);
			expect((await f.current())?.closeState).toBe("closed");
		} finally {
			await f.dispose();
		}
	});

	it("a delayed old verification cannot replace a newer accepted enrollment", async () => {
		const f = await fixture();
		const verified = Promise.withResolvers<VerifiedParentHost>();
		try {
			const old = f.broker.parentConnections.open(() => f.broker.parentConnections.close(old));
			const pending = f.broker.parentConnections.enroll(
				old,
				{ ...f.enrollment, epoch: "delayed" },
				() => verified.promise,
			);
			const next = f.broker.parentConnections.open(() => f.broker.parentConnections.close(next));
			const accepted = await f.broker.parentConnections.enroll(
				next,
				{ ...f.enrollment, epoch: "newest" },
				async () => f.host,
			);
			verified.resolve(f.host);
			await expect(pending).rejects.toThrow("superseded");
			expect(accepted.signal.aborted).toBe(false);
			expect(f.lease.signal.aborted).toBe(true);
		} finally {
			verified.resolve(f.host);
			await f.dispose();
		}
	});

	it("connection loss revokes seed/install hooks and reaps despite a live parent and fresh enrollment", async () => {
		const f = await fixture();
		try {
			await f.broker.reapSpawnOrphansOnce();
			expect((await f.current())?.orphanedAt).toBeUndefined();
			const prepared = Promise.withResolvers<string>();
			const commits: string[] = [];
			let aborts = 0;
			f.lease.signal.addEventListener("abort", () => aborts++);
			const install = f.lease.install(
				f.connection,
				() => prepared.promise,
				value => commits.push(value),
			);
			f.broker.parentConnections.close(f.connection);
			expect(aborts).toBe(1);
			prepared.resolve("private-context");
			await expect(install).rejects.toThrow("not owned");
			expect(commits).toEqual([]);
			const successor = f.broker.parentConnections.open(() => f.broker.parentConnections.close(successor));
			await expect(f.broker.parentConnections.enroll(successor, f.enrollment, async () => f.host)).rejects.toThrow(
				"not owned",
			);
			const newLease = await f.broker.parentConnections.enroll(
				successor,
				{ ...f.enrollment, epoch: "new-epoch" },
				async () => f.host,
			);
			expect(() => f.broker.parentConnections.bindChild(successor, newLease, f.authority.lifecycleIdentity)).toThrow(
				"another parent connection",
			);
			f.rows.push({ ...parentRow(), sessionId: "router-viewer" });
			await f.broker.reapSpawnOrphansOnce();
			await f.broker.reapSpawnOrphansOnce();
			expect(f.closed).toEqual(["4321:child-incarnation"]);
			expect((await f.current())?.closeState).toBe("closed");
		} finally {
			await f.dispose();
		}
	});

	it("replacement revokes the old lease and cannot transfer its child", async () => {
		const f = await fixture();
		try {
			const replacement = f.broker.parentConnections.open(() => f.broker.parentConnections.close(replacement));
			const lease = await f.broker.parentConnections.enroll(
				replacement,
				{ ...f.enrollment, epoch: "replacement" },
				async () => f.host,
			);
			expect(f.lease.signal.aborted).toBe(true);
			expect(lease.signal.aborted).toBe(false);
			expect(f.broker.parentConnections.owns(f.authority)).toBe(false);
			await f.broker.reapSpawnOrphansOnce();
			await f.broker.reapSpawnOrphansOnce();
			expect(f.closed).toEqual(["4321:child-incarnation"]);
		} finally {
			await f.dispose();
		}
	});

	it("retries an uncertain close during orphan reaping", async () => {
		const f = await fixture(true, "uncertain");
		try {
			await f.broker.reapSpawnOrphansOnce();
			expect(f.closed).toEqual(["4321:child-incarnation"]);
			expect((await f.current())?.closeState).toBe("closed");
		} finally {
			await f.dispose();
		}
	});

	it("retains a live parent, then closes the exact child after parent death despite a viewer", async () => {
		const f = await fixture();
		try {
			await f.broker.reapSpawnOrphansOnce();
			expect(f.closed).toEqual([]);
			expect((await f.current())?.orphanedAt).toBeUndefined();
			f.rows[0] = { ...parentRow(), live: false, terminal: true };
			f.rows.push({ ...parentRow(), sessionId: "human-viewer" });
			await f.broker.reapSpawnOrphansOnce();
			expect((await f.current())?.orphanedAt).toBeDefined();
			await f.broker.reapSpawnOrphansOnce();
			expect(f.closed).toEqual(["4321:child-incarnation"]);
			expect((await f.current())?.closeState).toBe("closed");
			await f.broker.reapSpawnOrphansOnce();
			expect(f.closed).toHaveLength(1);
		} finally {
			await f.dispose();
		}
	});

	for (const [name, change] of [
		["generation", { endpointGeneration: 8 }],
		["pid", { pid: 1235 }],
		["incarnation", { processIncarnation: "successor" }],
		["host incarnation", { hostIncarnation: "successor" }],
		["cwd", { locator: { ...parentRow().locator, cwd: "/other" } }],
		["state root", { locator: { ...parentRow().locator, stateRoot: "/other/state" } }],
		["ambiguous identity", { ambiguous: true }],
		["terminal uncertainty", { terminalUncertain: true }],
	] satisfies [string, Partial<IndexedSession>][]) {
		it(`does not transfer ownership to a parent with changed ${name}`, async () => {
			const f = await fixture();
			try {
				f.rows[0] = { ...parentRow(), ...change };
				await f.broker.reapSpawnOrphansOnce();
				await f.broker.reapSpawnOrphansOnce();
				expect(f.closed).toEqual(["4321:child-incarnation"]);
			} finally {
				await f.dispose();
			}
		});
	}

	it("cannot borrow a live master's matching owner id after its pinned parent disappears", async () => {
		const f = await fixture();
		try {
			f.rows[0] = {
				...parentRow(),
				sessionId: "master-host",
				masterRole: {
					version: 2,
					role: "master",
					ownerSessionId: "parent-session",
					launchPid: 1234,
					launchProcessIncarnation: "parent-incarnation",
					attestationEpoch: "master-epoch",
				},
			};
			await f.broker.reapSpawnOrphansOnce();
			await f.broker.reapSpawnOrphansOnce();
			expect(f.closed).toEqual(["4321:child-incarnation"]);
		} finally {
			await f.dispose();
		}
	});

	it("persists the complete parent pin and forbids rebinding an existing authority", async () => {
		const f = await fixture();
		try {
			expect(await f.current()).toMatchObject(f.authority);
			await expect(
				f.store.persistAuthority("parent-claim", {
					...f.authority,
					ownerIncarnation: "successor",
					updatedAt: f.authority.updatedAt + 1,
				}),
			).rejects.toThrow();
			expect((await f.current())?.ownerIncarnation).toBe("parent-incarnation");
		} finally {
			await f.dispose();
		}
	});

	it("does not publish invalid parent authority or permit seed admission, and returns no private payload", async () => {
		const f = await fixture();
		try {
			const owner = await f.store.claimOrJoin("invalid-parent", "c".repeat(64));
			if (owner.kind !== "owner") throw new Error("Expected a new claim");
			await f.store.persistTransition("invalid-parent", {
				claimId: owner.claim.claimId,
				from: "prepared",
				to: "substrate_starting",
				childId: "invalid-child",
			});
			const invalid = {
				...f.authority,
				authorityId: "invalid-authority",
				claimId: owner.claim.claimId,
				childId: "invalid-child",
				lifecycleIdentity: "invalid-parent",
				ownerKind: "unknown-secret-payload",
			} as unknown as SpawnAuthorityV1;
			await expect(
				f.store.persistTransition("invalid-parent", {
					claimId: owner.claim.claimId,
					from: "substrate_starting",
					to: "authority_active",
					childId: "invalid-child",
					authority: invalid,
				}),
			).rejects.toMatchObject({
				code: "invalid_transition",
				message: "Spawn authority transition was rejected.",
			});
			expect(f.store.authority("invalid-parent")).toBeUndefined();
			expect(f.store.spawnOwnersByChild().has("invalid-child")).toBe(false);
			await expect(
				f.store.persistTransition("invalid-parent", {
					claimId: owner.claim.claimId,
					from: "authority_active",
					to: "seed_prepared",
					seed: { version: 2, phase: "prepared", clientRef: "must-not-run" },
				}),
			).rejects.toMatchObject({ code: "stale_transition" });
			expect(f.store.claim("invalid-parent")?.state).toBe("substrate_starting");
			await f.store.releaseOwner("invalid-parent");
		} finally {
			await f.dispose();
		}
	});

	it("rejects incomplete parent pins, unknown owner kinds, and parent fields on legacy master rows", async () => {
		const f = await fixture();
		try {
			for (const field of [
				"ownerEndpointGeneration",
				"ownerPid",
				"ownerIncarnation",
				"ownerCwd",
				"ownerStateRoot",
			]) {
				expect(isSpawnAuthorityV1({ ...f.authority, [field]: undefined })).toBe(false);
			}
			expect(isSpawnAuthorityV1({ ...f.authority, ownerKind: "unknown" })).toBe(false);
			expect(isSpawnAuthorityV1({ ...f.authority, ownerKind: undefined })).toBe(false);
			expect(isSpawnAuthorityV1({ ...f.authority, ownerEndpointGeneration: 0 })).toBe(false);
			expect(isSpawnAuthorityV1({ ...f.authority, ownerPid: 0 })).toBe(false);
		} finally {
			await f.dispose();
		}
	});
});
