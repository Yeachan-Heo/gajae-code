import { describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Broker } from "../src/sdk/broker/broker";
import { getBrokerIdentityKey } from "../src/sdk/broker/identity";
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

async function fixture() {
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
	let verdict: "verified" | "gone" = "verified";
	const closed: string[] = [];
	const broker = new Broker({
		agentDir,
		masterOrphanGraceMs: 0,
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
	await broker.start();
	return {
		broker,
		rows,
		closed,
		authority,
		store,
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
