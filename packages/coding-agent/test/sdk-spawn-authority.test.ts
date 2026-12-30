import { describe, expect, it, spyOn } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withFileLock } from "../src/config/file-lock";
import {
	acquireTargetLock,
	ensureLaunchWorktree,
	evacuatePreWorktreeTarget,
	preWorktreeGjcStashPath,
	releasePreparedWorktreeBackup,
} from "../src/gjc-runtime/launch-worktree";
import { sessionRuntimeDir } from "../src/gjc-runtime/session-layout";
import {
	awaitSpawnHostRegistration,
	Broker,
	type SpawnRegistrationRequest,
	spawnRegistrationMatches,
} from "../src/sdk/broker/broker";
import { canonicalJson } from "../src/sdk/broker/canonical-json";
import { getBrokerIdentityKey } from "../src/sdk/broker/identity";
import {
	hasSessionLifecycleFailureEvidence,
	readSessionLifecycleFailure,
	setLifecycleCommandResolverForTest,
	setProcessIncarnationForTest,
	writeSessionLifecycleFailure,
	writeSessionLifecycleReady,
	writeSessionLifecycleStartupCommit,
} from "../src/sdk/broker/lifecycle";
import { LifecycleLedger } from "../src/sdk/broker/lifecycle-ledger";
import * as incarnationModule from "../src/sdk/broker/process-incarnation";
import { processIncarnation } from "../src/sdk/broker/process-incarnation";
import {
	type IndexedSession,
	resolveSessionLocator,
	SessionIndex,
	type SessionIndexEvent,
	sessionIndexChecksum,
} from "../src/sdk/broker/session-index";
import {
	isSpawnClaimV2,
	type SeedDeliveryV2,
	SpawnAuthorityStore,
	type SpawnClaimV2,
	type SpawnLifecycleOwnerResolution,
	type SpawnSubstrateProof,
} from "../src/sdk/broker/spawn-authority";
import { createSpawnSubstrateProvider } from "../src/sdk/broker/spawn-substrate";
import { SESSION_INDEX_EVENT_VERSION } from "../src/sdk/broker/state-version";
import { BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD } from "../src/sdk/host/control/runtime-gate";
import { isSpawnRelationV1, SPAWN_RELATION_VERSION, type SpawnRelationV1 } from "../src/sdk/subsession-relation";
import { trackTempDirs } from "./helpers/tracked-temp-dirs";

const trackedTemp = trackTempDirs();

const identityKey = "a".repeat(64);
const bindingMac = "b".repeat(64);
const temp = () => trackedTemp.mkdtemp(path.join(os.tmpdir(), "gjc-spawn-authority-"));
async function writeSpawnModelFixtures(agentDir: string): Promise<void> {
	await fs.writeFile(
		path.join(agentDir, "models.yml"),
		"providers:\n" +
			"  fixture-a:\n" +
			"    baseUrl: http://127.0.0.1:1/v1\n" +
			"    apiKey: fixture-key\n" +
			"    api: openai-completions\n" +
			"    models:\n" +
			"      - id: shared\n" +
			"        name: shared\n" +
			"        contextWindow: 32768\n" +
			"        maxTokens: 4096\n" +
			"  fixture-b:\n" +
			"    baseUrl: http://127.0.0.1:1/v1\n" +
			"    apiKey: fixture-key\n" +
			"    api: openai-completions\n" +
			"    models:\n" +
			"      - id: shared\n" +
			"        name: shared\n" +
			"        contextWindow: 32768\n" +
			"        maxTokens: 4096\n",
	);
	await fs.writeFile(path.join(agentDir, "config.yml"), "modelProviderOrder:\n  - fixture-b\n");
}

async function resolveFakeLifecycleOwner(proof: SpawnSubstrateProof): Promise<SpawnLifecycleOwnerResolution> {
	if (!Number.isSafeInteger(proof.pid) || !proof.pid || proof.pid <= 0 || !proof.processIncarnation)
		return { ok: false, code: "owner_proof_failed" };
	return { ok: true, owner: { pid: proof.pid, incarnation: proof.processIncarnation } };
}

const spawnSubstrateFake = {
	launch: async () => ({
		ok: true as const,
		proof: {
			substrateKind: "headless" as const,
			providerIdentity: "test-provider",
			pid: 4242,
			processIncarnation: "inc-4242",
		},
	}),
	verify: async () => "verified" as const,
	resolveLifecycleOwner: resolveFakeLifecycleOwner,
	close: async () => ({ ok: true }),
};
const spawnPromptLayerFake = {
	awaitRegistration: async (input: SpawnRegistrationRequest) => ({
		ok: true as const,
		registration: {
			sessionId: input.childId,
			lifecycleRequestId: input.effectMarker,
			endpointGeneration: 1,
			pid: 4242,
			processIncarnation: "inc-4242",
			cwd: input.cwd,
			stateRoot: input.stateRoot,
		},
	}),
	dispatch: async () => ({ kind: "accepted" as const, commandId: "cmd-1", turnId: "turn-1", acceptedAt: Date.now() }),
	reconcile: async () => ({ status: "terminal_ok" as const, commandId: "cmd-1", turnId: "turn-1" }),
};

describe("SpawnAuthorityStore", () => {
	it("reopens a canonical-only legacy claim and preserves canonical replay", async () => {
		const agentDir = await temp();
		const store = new SpawnAuthorityStore(agentDir, identityKey);
		await store.open();
		const owner = await store.claimOrJoin("legacy-canonical-replay", bindingMac, bindingMac);
		if (owner.kind !== "owner") throw new Error("expected owner");
		const file = path.join(agentDir, "sdk", "spawn-authority.jsonl");
		const row = JSON.parse((await fs.readFile(file, "utf8")).trim()) as {
			version: number;
			claim: SpawnClaimV2 & { requestBindingMac?: string };
			integrity: string;
		};
		delete row.claim.requestBindingMac;
		row.claim.state = "closed";
		row.claim.updatedAt += 1;
		row.integrity = createHmac("sha256", Buffer.from(identityKey, "hex"))
			.update(canonicalJson({ claim: row.claim }))
			.digest("hex");
		await fs.writeFile(file, `${canonicalJson(row)}\n`);
		const reopened = new SpawnAuthorityStore(agentDir, identityKey);
		await reopened.open();
		const replay = await reopened.claimOrJoin("legacy-canonical-replay", bindingMac, bindingMac);
		expect(replay.kind).toBe("terminal");
	});
	it("serializes concurrent store operations sharing one journal file after a partial append", async () => {
		const agentDir = await temp();
		const gate = Promise.withResolvers<void>();
		let entered = false;
		const writer = new SpawnAuthorityStore(agentDir, identityKey, {
			beforeSyncForTest: async () => {
				entered = true;
				await gate.promise;
			},
		});
		await writer.open();
		const writing = writer.claimOrJoin("identity", bindingMac);
		while (!entered) await Bun.sleep(1);
		const reader = new SpawnAuthorityStore(agentDir, identityKey);
		let opened = false;
		const opening = reader.open().then(() => {
			opened = true;
		});
		await Bun.sleep(10);
		expect(opened).toBe(false);
		gate.resolve();
		await writing;
		await opening;
		expect(reader.claims()).toHaveLength(1);
	});

	it("creates one durable prepared claim for concurrent same-identity callers", async () => {
		const agentDir = await temp();
		const gate = Promise.withResolvers<void>();
		let blocked = false;
		const store = new SpawnAuthorityStore(agentDir, identityKey, {
			beforeSyncForTest: async () => {
				if (blocked) return;
				blocked = true;
				await gate.promise;
			},
		});
		await store.open();
		const first = store.claimOrJoin("identity", bindingMac);
		while (!blocked) await Bun.sleep(1);
		const second = store.claimOrJoin("identity", bindingMac);
		gate.resolve();
		const [owner, joiner] = await Promise.all([first, second]);
		if (owner.kind !== "owner") throw new Error("expected owner claim");
		if (joiner.kind !== "in_progress") throw new Error("expected in-progress joiner");
		expect(owner.claim.claimId).toBe(joiner.claim.claimId);
		expect(owner.claim).toMatchObject({ state: "prepared", preSendLease: { status: "owned" } });
		expect((await Bun.file(store.file).text()).split("\n").filter(Boolean)).toHaveLength(1);
	});

	it("rejects a structural-binding mismatch without changing the claim", async () => {
		const agentDir = await temp();
		const store = new SpawnAuthorityStore(agentDir, identityKey);
		await store.open();
		const initial = await store.claimOrJoin("identity", bindingMac);
		await store.releaseOwner("identity");
		const conflict = await store.claimOrJoin("identity", "c".repeat(64));
		if (initial.kind !== "owner") throw new Error("expected initial owner claim");
		if (conflict.kind !== "idempotency_conflict") throw new Error("expected idempotency conflict");
		expect(conflict.claim).toEqual(initial.claim);
		expect((await Bun.file(store.file).text()).split("\n").filter(Boolean)).toHaveLength(1);
	});

	it("rotates exactly one recovery lease for a prepared claim and refuses later states", async () => {
		const agentDir = await temp();
		const firstStore = new SpawnAuthorityStore(agentDir, identityKey);
		await firstStore.open();
		const first = await firstStore.claimOrJoin("identity", bindingMac);
		expect(first.kind).toBe("owner");
		const recovered = new SpawnAuthorityStore(agentDir, identityKey);
		await recovered.open();
		const [owner, joiner] = await Promise.all([
			recovered.claimOrJoin("identity", bindingMac),
			recovered.claimOrJoin("identity", bindingMac),
		]);
		expect(owner.kind).toBe("owner");
		expect(joiner.kind).toBe("in_progress");
		if (owner.kind !== "owner" || first.kind !== "owner") throw new Error("claim ownership was not granted");
		expect(owner.recovery).toBe(true);
		expect(owner.claim.preSendLease?.epoch).not.toBe(first.claim.preSendLease?.epoch);

		await recovered.persistTransition("identity", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "child-1",
		});
		await recovered.releaseOwner("identity");
		const restarted = new SpawnAuthorityStore(agentDir, identityKey);
		await restarted.open();
		expect((await restarted.claimOrJoin("identity", bindingMac)).kind).toBe("replay");
	});

	it("does not publish authority when fsync preparation fails", async () => {
		const agentDir = await temp();
		const store = new SpawnAuthorityStore(agentDir, identityKey, {
			beforeSyncForTest: () => {
				throw new Error("injected sync failure");
			},
		});
		await store.open();
		await expect(store.claimOrJoin("identity", bindingMac)).rejects.toThrow("injected sync failure");
		expect(store.claims()).toHaveLength(0);
	});

	it("leaves no journal trace when the durability barrier fails, so a retry still reopens", async () => {
		const agentDir = await temp();
		let failNextSync = true;
		const store = new SpawnAuthorityStore(agentDir, identityKey, {
			beforeSyncForTest: () => {
				if (!failNextSync) return;
				failNextSync = false;
				throw new Error("injected sync failure");
			},
		});
		await store.open();
		await expect(store.claimOrJoin("identity", bindingMac)).rejects.toThrow("injected sync failure");
		// The failed append must not survive physically: otherwise the retry below
		// appends a second row for the same claim and reopen rejects the history.
		const retried = await store.claimOrJoin("identity", bindingMac);
		expect(retried.kind).toBe("owner");
		const reopened = new SpawnAuthorityStore(agentDir, identityKey);
		await reopened.open();
		expect(reopened.claims()).toHaveLength(1);
		expect(reopened.claim("identity")?.state).toBe("prepared");
	});

	it("rolls back when the parent-directory barrier fails, not just the file barrier", async () => {
		const agentDir = await temp();
		let failNextDirectorySync = true;
		const store = new SpawnAuthorityStore(agentDir, identityKey, {
			beforeDirectorySyncForTest: () => {
				if (!failNextDirectorySync) return;
				failNextDirectorySync = false;
				throw new Error("injected directory barrier failure");
			},
		});
		await store.open();
		await expect(store.claimOrJoin("identity", bindingMac)).rejects.toThrow("injected directory barrier failure");
		// The row was file-synced before the directory barrier threw; without a
		// rollback spanning that barrier it would survive and the retry below would
		// append a duplicate that makes reopen reject the whole journal.
		const retried = await store.claimOrJoin("identity", bindingMac);
		expect(retried.kind).toBe("owner");
		const reopened = new SpawnAuthorityStore(agentDir, identityKey);
		await reopened.open();
		expect(reopened.claims()).toHaveLength(1);
	});

	it("strictly rejects sensitive or generic-hash claim fields", () => {
		const base = {
			version: 2,
			claimId: "claim",
			lifecycleIdentity: "identity",
			requestBindingMac: "c".repeat(64),
			bindingMac,
			state: "prepared",
			createdAt: 1,
			updatedAt: 1,
		};
		expect(isSpawnClaimV2(base)).toBe(true);
		for (const field of [
			"task",
			"prompt",
			"rawCapability",
			"taskDigest",
			"idempotencyKey",
			"fingerprint",
			"requestHash",
			"endpointCredential",
			"childStderr",
		])
			expect(isSpawnClaimV2({ ...base, [field]: "forbidden" })).toBe(false);
	});

	describe("Broker spawn admission", () => {
		it("keeps low-entropy task and capability material out of claim, ledger, and response", async () => {
			const agentDir = await temp();
			const task = "task-0000";
			const capability = "capability-0000";
			const broker = new Broker({
				agentDir,
				spawnSubstrateProvider: spawnSubstrateFake,
				spawnPromptLayer: spawnPromptLayerFake,
				masterCapabilityVerifier: {
					verifyMasterCapability: async (_ownerSessionId, rawCapability, _attestationEpoch) => ({
						allowed: rawCapability === capability,
					}),
				},
			});
			await broker.start();
			try {
				const response = await broker.handleRequest(
					"session.spawn",
					{
						task,
						masterCapability: capability,
						ownerSessionId: "master-1",
						attestationEpoch: "epoch-1",
						cwd: agentDir,
					},
					"raw-idempotency-key",
				);
				expect(response).toMatchObject({
					ok: true,
					result: { code: "spawn_accepted", seed: { phase: "accepted", status: "accepted" } },
				});
				const lookup = await broker.handleRequest(
					"broker.lookup_lifecycle",
					{ operation: "session.spawn", fingerprint: "not-a-spawn-fingerprint" },
					"raw-idempotency-key",
				);
				expect(lookup).toMatchObject({ ok: false, error: { code: "invalid_input" } });
				const artifacts = await Promise.all([
					Bun.file(path.join(agentDir, "sdk", "spawn-authority.jsonl")).text(),
					Bun.file(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl")).text(),
				]);
				for (const candidate of [
					task,
					capability,
					createHash("sha256").update(task).digest("hex"),
					createHash("sha256").update(capability).digest("hex"),
					createHmac("sha256", "test-key").update(task).digest("hex"),
					createHmac("sha256", "test-key").update(capability).digest("hex"),
					"raw-idempotency-key",
				]) {
					expect(artifacts.join("\n")).not.toContain(candidate);
					expect(JSON.stringify(response)).not.toContain(candidate);
				}
			} finally {
				await broker.stop();
			}
		});
	});

	it("does not let a completed spawn mirror fence an unrelated lifecycle request", async () => {
		const agentDir = await temp();
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: { verifyMasterCapability: async () => ({ allowed: true }) },
			spawnSubstrateProvider: spawnSubstrateFake,
			spawnPromptLayer: spawnPromptLayerFake,
		});
		await broker.start();
		try {
			await expect(
				broker.handleRequest(
					"session.spawn",
					{
						task: "spawn-mirror-task",
						masterCapability: "spawn-mirror-capability",
						ownerSessionId: "spawn-mirror-owner",
						attestationEpoch: "spawn-mirror-epoch",
						cwd: agentDir,
					},
					"spawn-mirror-key",
				),
			).resolves.toMatchObject({
				ok: true,
				result: { code: "spawn_accepted" },
			});
			await expect(
				broker.handleRequest("session.delete", { sessionId: "unrelated-session" }, "unrelated-delete-key"),
			).resolves.toEqual({ ok: true, result: { sessionId: "unrelated-session" } });
		} finally {
			await broker.stop();
		}
	});

	it("marks the spawn mirror so it never fences once its claim leaves the journal", async () => {
		const agentDir = await temp();
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: { verifyMasterCapability: async () => ({ allowed: true }) },
			spawnSubstrateProvider: spawnSubstrateFake,
			spawnPromptLayer: spawnPromptLayerFake,
		});
		await broker.start();
		try {
			await expect(
				broker.handleRequest(
					"session.spawn",
					{
						task: "spawn-anchor-task",
						masterCapability: "spawn-anchor-capability",
						ownerSessionId: "spawn-anchor-owner",
						attestationEpoch: "spawn-anchor-epoch",
						cwd: agentDir,
					},
					"spawn-anchor-key",
				),
			).resolves.toMatchObject({ ok: true, result: { code: "spawn_accepted" } });
		} finally {
			await broker.stop();
		}
		const rows = (await Bun.file(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl")).text())
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { operationKey?: string; spawnAnchor?: boolean });
		const mirrors = rows.filter(row => row.operationKey === undefined);
		expect(mirrors.length).toBeGreaterThan(0);
		expect(mirrors.every(row => row.spawnAnchor === true)).toBe(true);
		// Without the spawn-authority claims (the orphaned case), the mirror still does not fence.
		const reopened = await new LifecycleLedger(agentDir).open();
		expect(reopened.hasLegacyIdentity(new Set(), { ignoreFinalRows: true })).toBe(false);
		expect(reopened.hasLegacyIdentity()).toBe(false);
	});

	it("admits after the spawn-authority journal is deleted and the broker restarts, fencing pre-marker mirrors until attested", async () => {
		const agentDir = await temp();
		const sdkDir = path.join(agentDir, "sdk");
		const ledgerPath = path.join(sdkDir, "lifecycle-ledger.jsonl");
		const journalPath = path.join(sdkDir, "spawn-authority.jsonl");
		const attestationPath = path.join(sdkDir, "lifecycle-ledger.spawn-anchor-attestation.json");
		const options = {
			agentDir,
			masterCapabilityVerifier: { verifyMasterCapability: async () => ({ allowed: true }) },
			spawnSubstrateProvider: spawnSubstrateFake,
			spawnPromptLayer: spawnPromptLayerFake,
		};
		const spawner = new Broker(options);
		await spawner.start();
		try {
			await expect(
				spawner.handleRequest(
					"session.spawn",
					{
						task: "journal-loss-task",
						masterCapability: "journal-loss-capability",
						ownerSessionId: "journal-loss-owner",
						attestationEpoch: "journal-loss-epoch",
						cwd: agentDir,
					},
					"journal-loss-key",
				),
			).resolves.toMatchObject({ ok: true, result: { code: "spawn_accepted" } });
		} finally {
			await spawner.stop();
		}
		const closeUnrelated = async (key: string) => {
			const broker = new Broker(options);
			setLifecycleCommandResolverForTest(broker, () => ({ file: path.join(agentDir, "missing-gjc"), args: [] }));
			await broker.start();
			try {
				expect(broker.ledger.get(mirrorIdentity)).toBeDefined();
				return await broker.handleRequest("session.close", { sessionId: "unrelated-session" }, key);
			} finally {
				setLifecycleCommandResolverForTest(broker, undefined);
				await broker.stop();
			}
		};
		const ledgerRows = async () =>
			(await fs.readFile(ledgerPath, "utf8"))
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as Record<string, unknown>);
		const mirrors = (await ledgerRows()).filter(row => row.operationKey === undefined);
		expect(mirrors).toHaveLength(1);
		expect(mirrors[0]).toMatchObject({ state: "accepted", spawnAnchor: true });
		const mirrorIdentity = mirrors[0]!.identity as string;
		const ambiguous = {
			ok: false,
			error: { code: "legacy_lifecycle_ambiguous", message: "legacy lifecycle request has an ambiguous target" },
		};
		const notIndexed = { ok: false, error: { code: "not_found", message: "session is not indexed" } };

		// The claim leaves the journal entirely; the marked mirror still never fences.
		await fs.rm(journalPath);
		await expect(closeUnrelated("after-journal-loss")).resolves.toEqual(notIndexed);

		// The same mirror written by a pre-marker broker stays fenced: nothing durable proves it.
		const rows = await ledgerRows();
		const premarker = rows.map(row => {
			if (row.identity !== mirrorIdentity) return row;
			const { spawnAnchor: _marker, ...rest } = row;
			return rest;
		});
		await fs.writeFile(ledgerPath, premarker.map(row => `${JSON.stringify(row)}\n`).join(""));
		await fs.rm(journalPath, { force: true });
		await expect(closeUnrelated("premarker-unattested")).resolves.toEqual(ambiguous);
		expect(await Bun.file(attestationPath).exists()).toBe(false);

		// An unreadable attestation never blocks broker start; the mirror stays fenced.
		await fs.mkdir(attestationPath);
		await expect(closeUnrelated("premarker-attestation-directory")).resolves.toEqual(ambiguous);
		await fs.rmdir(attestationPath);
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			await fs.writeFile(attestationPath, `${JSON.stringify({ version: 1, identities: [mirrorIdentity] })}\n`);
			await fs.chmod(attestationPath, 0o000);
			try {
				await expect(closeUnrelated("premarker-attestation-unreadable")).resolves.toEqual(ambiguous);
			} finally {
				await fs.chmod(attestationPath, 0o600);
			}
			await fs.rm(attestationPath);
		}

		// An operator attestation for that identity lifts the fence after the next restart.
		await fs.writeFile(attestationPath, `${JSON.stringify({ version: 1, identities: [mirrorIdentity] })}\n`);
		await fs.rm(journalPath, { force: true });
		await expect(closeUnrelated("premarker-attested")).resolves.toEqual(notIndexed);
	});

	it("projects a base-version parent authority without a relation into the retained graph", async () => {
		const agentDir = await temp();
		const store = new SpawnAuthorityStore(agentDir, identityKey);
		await store.open();
		const owner = await store.claimOrJoin("legacy-authority", bindingMac, bindingMac, "legacy-parent");
		if (owner.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("legacy-authority", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "legacy-child",
		});
		const at = Date.now();
		await store.persistTransition("legacy-authority", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "legacy-child",
			authority: {
				version: 1,
				authorityId: "legacy-authority-id",
				claimId: owner.claim.claimId,
				childId: "legacy-child",
				ownerSessionId: "legacy-parent",
				ownerKind: "parent",
				ownerEndpointGeneration: 1,
				ownerPid: 123,
				ownerIncarnation: "owner-inc",
				ownerCwd: "/workspace/legacy-parent",
				ownerStateRoot: "/workspace/legacy-parent/.gjc/state",
				lifecycleIdentity: "legacy-authority",
				substrateKind: "headless",
				providerIdentity: "legacy-provider",
				pid: 123,
				processIncarnation: "legacy-inc",
				endpointGeneration: 2,
				endpointPid: 123,
				endpointIncarnation: "legacy-inc",
				endpointCwd: "/workspace/legacy-child",
				endpointStateRoot: "/workspace/legacy-child/.gjc/state",
				closeState: "active",
				createdAt: at,
				updatedAt: at,
			},
		});
		const relations = store.relationsForParent("legacy-parent");
		expect(relations).toHaveLength(1);
		expect(isSpawnRelationV1(relations[0]!.relation)).toBe(true);
		expect(relations[0]).toMatchObject({
			closeState: "active",
			relation: {
				parentSessionId: "legacy-parent",
				rootSessionId: "legacy-parent",
				childSessionId: "legacy-child",
				createdAt: at,
				workspace: { cwd: "/workspace/legacy-child", worktreeRoot: null },
			},
		});
		expect(store.spawnRelationsByChild().get("legacy-child")?.relation).toEqual(relations[0]!.relation);
	});

	it("does not project ordinary base-version session.spawn authorities as hosted children", async () => {
		const agentDir = await temp();
		const store = new SpawnAuthorityStore(agentDir, identityKey);
		await store.open();
		const owner = await store.claimOrJoin("ordinary-authority", bindingMac);
		if (owner.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("ordinary-authority", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "ordinary-child",
		});
		const at = Date.now();
		await store.persistTransition("ordinary-authority", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "ordinary-child",
			authority: {
				version: 1,
				authorityId: "ordinary-authority-id",
				claimId: owner.claim.claimId,
				childId: "ordinary-child",
				ownerSessionId: "master-session",
				lifecycleIdentity: "ordinary-authority",
				substrateKind: "headless",
				providerIdentity: "ordinary-provider",
				pid: 123,
				processIncarnation: "ordinary-inc",
				endpointGeneration: 2,
				endpointPid: 123,
				endpointIncarnation: "ordinary-inc",
				endpointCwd: "/workspace/ordinary-child",
				endpointStateRoot: "/workspace/ordinary-child/.gjc/state",
				closeState: "active",
				createdAt: at,
				updatedAt: at,
			},
		});
		expect(store.relationsForParent("master-session")).toEqual([]);
		expect(store.spawnRelationsByChild().has("ordinary-child")).toBe(false);
	});

	it("replays a mixed-platform parent relation on the current host", async () => {
		const agentDir = await temp();
		const store = new SpawnAuthorityStore(agentDir, identityKey);
		await store.open();
		const owner = await store.claimOrJoin("windows-relation", bindingMac);
		if (owner.kind !== "owner") throw new Error("expected owner");
		const at = Date.now();
		await store.persistTransition("windows-relation", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "windows-child",
		});
		const relation: SpawnRelationV1 = {
			version: SPAWN_RELATION_VERSION,
			relationId: "windows-relation-id",
			parentSessionId: "windows-parent",
			rootSessionId: "windows-parent",
			childSessionId: "windows-child",
			createdAt: at,
			workspace: {
				cwd: "C:\\workspace\\windows-child",
				worktreeRoot: "C:\\workspace\\windows-child",
				worktree: {
					path: "C:\\workspace\\windows-child",
					name: "task-a",
					branch: "task-a",
					created: true,
					reused: false,
				},
			},
		};
		await store.persistTransition("windows-relation", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "windows-child",
			authority: {
				version: 1,
				authorityId: "windows-authority",
				claimId: owner.claim.claimId,
				childId: "windows-child",
				ownerSessionId: "windows-parent",
				ownerKind: "parent",
				ownerEndpointGeneration: 1,
				ownerPid: 4242,
				ownerIncarnation: "owner-inc",
				ownerCwd: "C:\\workspace\\parent",
				ownerStateRoot: "C:\\workspace\\parent\\.gjc\\state",
				lifecycleIdentity: "windows-relation",
				substrateKind: "headless",
				providerIdentity: "test-provider",
				pid: 4242,
				processIncarnation: "inc-4242",
				endpointGeneration: 2,
				endpointPid: 4242,
				endpointIncarnation: "inc-4242",
				endpointCwd: "C:\\workspace\\windows-child",
				endpointStateRoot: "C:\\workspace\\windows-child\\.gjc\\state",
				closeState: "active",
				relation,
				createdAt: at,
				updatedAt: at,
			},
		});
		const reopened = new SpawnAuthorityStore(agentDir, identityKey);
		await reopened.open();
		expect(reopened.relationsForParent("windows-parent")).toEqual([{ relation, closeState: "active" }]);
	});

	it("projects a legacy authority with a foreign-platform locator into the retained graph", async () => {
		const agentDir = await temp();
		const store = new SpawnAuthorityStore(agentDir, identityKey);
		await store.open();
		const owner = await store.claimOrJoin("legacy-windows", bindingMac, bindingMac, "legacy-windows-parent");
		if (owner.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("legacy-windows", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "legacy-windows-child",
		});
		const at = Date.now();
		await store.persistTransition("legacy-windows", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "legacy-windows-child",
			authority: {
				version: 1,
				authorityId: "legacy-windows-authority",
				claimId: owner.claim.claimId,
				childId: "legacy-windows-child",
				ownerSessionId: "legacy-windows-parent",
				ownerKind: "parent",
				ownerEndpointGeneration: 1,
				ownerPid: 123,
				ownerIncarnation: "owner-inc",
				ownerCwd: "C:\\workspace\\legacy-parent",
				ownerStateRoot: "C:\\workspace\\legacy-parent\\.gjc\\state",
				lifecycleIdentity: "legacy-windows",
				substrateKind: "headless",
				providerIdentity: "legacy-provider",
				pid: 123,
				processIncarnation: "legacy-inc",
				endpointGeneration: 2,
				endpointPid: 123,
				endpointIncarnation: "legacy-inc",
				endpointCwd: "C:\\workspace\\legacy-child",
				endpointStateRoot: "C:\\workspace\\legacy-child\\.gjc\\state",
				closeState: "active",
				createdAt: at,
				updatedAt: at,
			},
		});
		const relations = store.relationsForParent("legacy-windows-parent");
		expect(relations).toHaveLength(1);
		expect(isSpawnRelationV1(relations[0]!.relation)).toBe(true);
		expect(relations[0]).toMatchObject({
			closeState: "active",
			relation: {
				parentSessionId: "legacy-windows-parent",
				childSessionId: "legacy-windows-child",
				workspace: { cwd: "C:\\workspace\\legacy-child", worktreeRoot: null },
			},
		});
		expect(store.spawnRelationsByChild().get("legacy-windows-child")?.relation).toEqual(relations[0]!.relation);
	});

	it("persists and replays a foreign-platform worktree intent on the current host", async () => {
		const agentDir = await temp();
		const store = new SpawnAuthorityStore(agentDir, identityKey);
		await store.open();
		const intent = {
			version: 1 as const,
			repoRoot: "C:\\workspace\\repo",
			worktreePath: "C:\\workspace\\repo\\.worktrees\\shared",
			detached: false,
			baseRef: "HEAD",
			branchName: "shared",
			existedBefore: true,
			branchExistedBefore: true,
			ownershipProof: "shared-worktree-ownership-proof",
		};
		const owner = await store.claimOrJoin("windows-worktree", bindingMac, bindingMac, "parent-session", intent);
		expect(owner.kind).toBe("owner");
		const reopened = new SpawnAuthorityStore(agentDir, identityKey);
		await reopened.open();
		expect(reopened.claim("windows-worktree")?.worktree).toEqual(intent);
	});

	it("reserves a worktree target across pending claims until the host is indexed or the claim closes", async () => {
		const agentDir = await temp();
		const store = new SpawnAuthorityStore(agentDir, identityKey);
		await store.open();
		const intent = {
			version: 1 as const,
			repoRoot: "/workspace/repo",
			worktreePath: "/workspace/repo/.worktrees/shared",
			detached: false,
			baseRef: "HEAD",
			branchName: "shared",
			existedBefore: true,
			branchExistedBefore: true,
			ownershipProof: "shared-worktree-ownership-proof",
		};
		const first = await store.claimOrJoin("first", bindingMac, bindingMac, "parent-session", intent);
		if (first.kind !== "owner") throw new Error("expected first owner");
		const competing = await store.claimOrJoin("second", bindingMac, bindingMac, "parent-session", intent);
		expect(competing).toMatchObject({ kind: "worktree_in_use" });
		await store.persistTransition("first", {
			claimId: first.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "shared-child",
		});
		const activeAt = Date.now();
		const authority = {
			version: 1 as const,
			authorityId: "shared-authority-id",
			claimId: first.claim.claimId,
			childId: "shared-child",
			ownerSessionId: "parent-session",
			ownerKind: "parent" as const,
			ownerEndpointGeneration: 1,
			ownerPid: 123,
			ownerIncarnation: "owner-inc",
			ownerCwd: "/workspace/parent",
			ownerStateRoot: "/workspace/parent/.gjc/state",
			lifecycleIdentity: "first",
			substrateKind: "headless" as const,
			providerIdentity: "shared-provider",
			pid: 123,
			processIncarnation: "child-inc",
			endpointGeneration: 2,
			endpointPid: 123,
			endpointIncarnation: "child-inc",
			endpointCwd: intent.worktreePath,
			endpointStateRoot: `${intent.worktreePath}/.gjc/state`,
			closeState: "active" as const,
			createdAt: activeAt,
			updatedAt: activeAt,
		};
		await store.persistTransition("first", {
			claimId: first.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "shared-child",
			authority,
		});
		const whileActive = await store.claimOrJoin("active-competing", bindingMac, bindingMac, "parent-session", intent);
		expect(whileActive).toMatchObject({ kind: "worktree_in_use" });
		await store.persistTransition("first", {
			claimId: first.claim.claimId,
			from: "authority_active",
			to: "closed",
			authority: {
				...authority,
				closeState: "closed",
				closedAt: activeAt + 1,
				updatedAt: activeAt + 1,
			},
		});
		const retried = await store.claimOrJoin("third", bindingMac, bindingMac, "parent-session", intent);
		expect(retried.kind).toBe("owner");
	});
});

describe("Broker spawn flow driver", () => {
	const verifier = {
		verifyMasterCapability: async () => ({ allowed: true }),
	};
	const spawnInput = (task = "flow-task") => ({
		task,
		masterCapability: "flow-capability",
		ownerSessionId: "master-flow",
		attestationEpoch: "epoch-flow",
		cwd: process.cwd(),
	});
	async function latestClaim(agentDir: string): Promise<SpawnClaimV2 | undefined> {
		const source = await Bun.file(path.join(agentDir, "sdk", "spawn-authority.jsonl")).text();
		const lines = source.split("\n").filter(Boolean);
		const last = lines.at(-1);
		if (!last) return undefined;
		return (JSON.parse(last) as { claim: SpawnClaimV2 }).claim;
	}

	it("admits a macOS-shaped /var registration when the child publishes /private/var", async () => {
		const agentDir = await temp();
		const physical = path.join(agentDir, "private", "var", "folders", "workspace");
		const lexical = path.join(agentDir, "var", "folders", "workspace");
		await fs.mkdir(path.join(physical, ".gjc", "state"), { recursive: true });
		await fs.symlink(path.join(agentDir, "private", "var"), path.join(agentDir, "var"), "dir");
		const owner = { pid: process.pid, incarnation: "host-macos" };
		const candidate = {
			sessionId: "child-macos",
			endpointGeneration: 1,
			pid: process.pid,
			processIncarnation: owner.incarnation,
			lifecycleRequestId: "marker-macos",
			live: true,
			terminal: false,
			terminalUncertain: false,
			locator: {
				cwd: physical,
				worktreeRoot: physical,
				stateRoot: path.join(physical, ".gjc", "state"),
			},
		} as IndexedSession;
		try {
			expect(
				spawnRegistrationMatches(candidate, {
					childId: "child-macos",
					cwd: lexical,
					stateRoot: path.join(lexical, ".gjc", "state"),
					owner,
					effectMarker: "marker-macos",
				}),
			).toBe(true);
			expect(
				spawnRegistrationMatches(candidate, {
					childId: "child-macos",
					cwd: lexical,
					stateRoot: path.join(agentDir, "other", ".gjc", "state"),
					owner,
					effectMarker: "marker-macos",
				}),
			).toBe(false);
			for (const expected of [
				{ owner: { ...owner, pid: owner.pid + 1 }, effectMarker: "marker-macos" },
				{ owner: { ...owner, incarnation: "supervisor-incarnation" }, effectMarker: "marker-macos" },
				{ owner, effectMarker: "other-marker" },
			]) {
				expect(
					spawnRegistrationMatches(candidate, {
						childId: "child-macos",
						cwd: lexical,
						stateRoot: path.join(lexical, ".gjc", "state"),
						...expected,
					}),
				).toBe(false);
			}
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});
	for (const mismatch of ["pid", "incarnation", "effectMarker"] as const) {
		it(`rejects a registration with the wrong host ${mismatch} and cleans up the original substrate`, async () => {
			const agentDir = await temp();
			const proof: SpawnSubstrateProof = {
				substrateKind: "tmux",
				providerIdentity: "readiness-provider",
				nativeSessionId: "$23",
				pid: 980,
				processIncarnation: "shell-980",
				ownerGeneration: 4,
				stateFileProof: { socket: "fixture-socket" },
			};
			const owner = { pid: 981, incarnation: "host-981" };
			const closed: SpawnSubstrateProof[] = [];
			let registrationInput: SpawnRegistrationRequest | undefined;
			let writtenMarker: unknown;
			let registrations = 0;
			let dispatches = 0;
			const broker = new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: {
					launch: async () => ({ ok: true, proof }),
					resolveLifecycleOwner: async (observed, deadlineAt) => {
						expect(observed).toEqual(proof);
						expect(deadlineAt).toBeGreaterThan(Date.now());
						return { ok: true, owner };
					},
					verify: async observed => {
						expect(observed).toEqual(proof);
						return "verified";
					},
					close: async observed => {
						closed.push(observed);
						return { ok: true };
					},
				},
				spawnPromptLayer: {
					...spawnPromptLayerFake,
					awaitRegistration: async input => {
						registrations += 1;
						registrationInput = input;
						writtenMarker = await Bun.file(
							path.join(input.stateRoot, "sdk", `${input.childId}.lifecycle.json`),
						).json();
						return {
							ok: true,
							registration: {
								sessionId: input.childId,
								endpointGeneration: 1,
								pid: mismatch === "pid" ? 980 : owner.pid,
								processIncarnation: mismatch === "incarnation" ? "shell-980" : owner.incarnation,
								lifecycleRequestId: mismatch === "effectMarker" ? "wrong-effect-marker" : input.effectMarker,
								cwd: input.cwd,
								stateRoot: input.stateRoot,
							},
						};
					},
					dispatch: async () => {
						dispatches += 1;
						return { kind: "pre_send_rejected" };
					},
				},
			});
			await broker.start();
			try {
				const response = await broker.handleRequest(
					"session.spawn",
					{ ...spawnInput(), cwd: agentDir },
					`wrong-${mismatch}`,
				);
				// The mismatched host is never adopted; the proven release makes the
				// failure an ordinary pre-send rejection with no seed.
				expect(response).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
				expect(registrations).toBe(1);
				expect(registrationInput?.owner).toEqual(owner);
				expect(writtenMarker).toMatchObject({ ...owner, effectMarker: registrationInput?.effectMarker });
				expect(dispatches).toBe(0);
				expect(closed).toEqual([proof]);
				const claim = await latestClaim(agentDir);
				expect(claim?.state).toBe("pre_send_rejected");
				expect(claim?.failure?.code).toBe("child_registration_timeout");
				expect(claim?.seed).toBeUndefined();
			} finally {
				await broker.stop();
				await fs.rm(agentDir, { recursive: true, force: true });
			}
		});
	}

	for (const failure of [
		"owner_deadline",
		"owner_unsupported",
		"owner_proof_failed",
		"owner_ambiguous",
		"throw",
		"missing_pid",
		"missing_incarnation",
	] as const) {
		it(`writes no marker or seed when owner proof or resolution fails: ${failure}`, async () => {
			const agentDir = await temp();
			const missingProof = failure === "missing_pid" || failure === "missing_incarnation";
			const proof: SpawnSubstrateProof = {
				substrateKind: "headless",
				providerIdentity: "owner-failure-provider",
				...(failure === "missing_pid" ? {} : { pid: 982 }),
				...(failure === "missing_incarnation" ? {} : { processIncarnation: "inc-982" }),
			};
			let markerPath: string | undefined;
			let resolutions = 0;
			let registrations = 0;
			let dispatches = 0;
			const closed: SpawnSubstrateProof[] = [];
			const broker = new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: {
					launch: async spec => {
						const request = JSON.parse(spec.env?.GJC_SDK_LIFECYCLE_REQUEST ?? "{}") as { stateRoot: string };
						markerPath = path.join(request.stateRoot, "sdk", `${spec.childSessionId}.lifecycle.json`);
						return { ok: true, proof };
					},
					resolveLifecycleOwner: async observed => {
						resolutions += 1;
						expect(observed).toEqual(proof);
						if (failure === "throw") throw new Error("owner observation failed");
						if (failure === "missing_pid" || failure === "missing_incarnation")
							return resolveFakeLifecycleOwner(observed);
						return { ok: false, code: failure };
					},
					verify: async () => "verified",
					close: async observed => {
						closed.push(observed);
						return { ok: true };
					},
				},
				spawnPromptLayer: {
					...spawnPromptLayerFake,
					awaitRegistration: async input => {
						registrations += 1;
						return spawnPromptLayerFake.awaitRegistration(input);
					},
					dispatch: async () => {
						dispatches += 1;
						return { kind: "pre_send_rejected" };
					},
				},
			});
			await broker.start();
			try {
				const response = await broker.handleRequest(
					"session.spawn",
					{ ...spawnInput(), cwd: agentDir },
					`owner-${failure}`,
				);
				expect(response).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
				expect(resolutions).toBe(missingProof ? 0 : 1);
				expect(registrations).toBe(0);
				expect(dispatches).toBe(0);
				expect(closed).toEqual([proof]);
				if (!markerPath) throw new Error("launch did not capture marker path");
				expect(await Bun.file(markerPath).exists()).toBe(false);
				const claim = await latestClaim(agentDir);
				expect(claim?.state).toBe("pre_send_rejected");
				expect(claim?.failure?.code).toBe(
					missingProof
						? "substrate_proof_failed"
						: failure === "throw"
							? "child_registration_failed"
							: "lifecycle_owner_unresolved",
				);
				expect(claim?.seed).toBeUndefined();
			} finally {
				await broker.stop();
				await fs.rm(agentDir, { recursive: true, force: true });
			}
		});
	}

	it.each([
		["fails, then its substrate is gone", "fail", "gone", true],
		["throws, then its substrate is gone", "throw", "gone", true],
		["refuses an already gone substrate", "refuse_gone", "gone", true],
		["fails while its substrate stays live", "fail", "verified", false],
		["fails and its substrate is replaced", "fail", "mismatch", false],
	] as const)("releases an unowned managed substrate whose close %s only on proven absence", async (_case, close, after, released) => {
		const agentDir = await temp();
		let verdict: "verified" | "mismatch" | "gone" = "verified";
		let closes = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: true as const,
					proof: {
						substrateKind: "tmux" as const,
						providerIdentity: "unowned-release-provider",
						nativeSessionId: "$8",
						pid: 996,
						processIncarnation: "inc-996",
						ownerGeneration: 3,
					},
				}),
				// The host gives up at its readiness cutoff while its owner stays unresolved.
				resolveLifecycleOwner: async () => ({ ok: false, code: "owner_deadline" }),
				verify: async () => verdict,
				close: async () => {
					closes += 1;
					// The supervisor exits on its own while the exact close runs.
					verdict = after;
					if (close === "throw") throw new Error("gjc_tmux_owner_unverifiable:child");
					return { ok: false, code: close === "refuse_gone" ? "substrate_gone" : "substrate_close_failed" };
				},
			},
			spawnPromptLayer: spawnPromptLayerFake,
		});
		await broker.start();
		try {
			const response = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), cwd: agentDir },
				`unowned-release-${close}-${after}`,
			);
			expect(closes).toBe(1);
			const claim = await latestClaim(agentDir);
			if (released) {
				expect(response).toMatchObject({
					ok: false,
					error: { code: "spawn_failed", details: { code: "lifecycle_owner_unresolved" } },
				});
				expect(claim).toMatchObject({
					state: "pre_send_rejected",
					failure: { code: "lifecycle_owner_unresolved" },
				});
			} else {
				expect(response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
				expect(claim).toMatchObject({
					state: "uncertain",
					failure: { code: "child_registration_release_unproven" },
				});
			}
		} finally {
			await broker.stop();
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("fences every effect behind a durable transition and dispatches exactly once", async () => {
		const agentDir = await temp();
		const observed: {
			atLaunch?: string;
			atDispatch?: string;
			leaseAtDispatch?: string;
			launches: number;
			dispatches: number;
		} = {
			launches: 0,
			dispatches: 0,
		};
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => {
					observed.launches += 1;
					observed.atLaunch = (await latestClaim(agentDir))?.state;
					return {
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "flow-provider",
							pid: 999,
							processIncarnation: "inc-999",
						},
					};
				},
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async (input: SpawnRegistrationRequest) => ({
					ok: true as const,
					registration: {
						sessionId: input.childId,
						lifecycleRequestId: input.effectMarker,
						endpointGeneration: 1,
						pid: 999,
						processIncarnation: "inc-999",
						cwd: input.cwd,
						stateRoot: input.stateRoot,
					},
				}),
				dispatch: async () => {
					observed.dispatches += 1;
					const claim = await latestClaim(agentDir);
					observed.atDispatch = claim?.state;
					observed.leaseAtDispatch = claim?.preSendLease?.status;
					return { kind: "accepted" as const, commandId: "cmd-flow", turnId: "turn-flow", acceptedAt: 1234 };
				},
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const [first, second] = await Promise.all([
				broker.handleRequest("session.spawn", spawnInput(), "flow-key"),
				broker.handleRequest("session.spawn", spawnInput(), "flow-key"),
			]);
			const responses = [first, second] as { ok: boolean }[];
			const success = responses.filter(response => response.ok);
			expect(success).toHaveLength(1);
			expect(success[0]).toMatchObject({
				ok: true,
				result: {
					code: "spawn_accepted",
					substrateKind: "headless",
					seed: { phase: "accepted", commandId: "cmd-flow", turnId: "turn-flow" },
				},
			});
			expect(responses.find(response => !response.ok)).toMatchObject({
				ok: false,
				error: { code: expect.stringMatching(/^(spawn_in_progress|idempotency_conflict)$/) },
			});
			expect(observed.launches).toBe(1);
			expect(observed.dispatches).toBe(1);
			expect(observed.atLaunch).toBe("substrate_starting");
			expect(observed.atDispatch).toBe("dispatching");
			expect(observed.leaseAtDispatch).toBe("consumed");
			const replay = await broker.handleRequest("session.spawn", spawnInput(), "flow-key");
			expect(replay).toMatchObject({ ok: true, result: { code: "spawn_replayed" } });
			expect(observed.launches).toBe(1);
			expect(observed.dispatches).toBe(1);
		} finally {
			await broker.stop();
		}
	});

	it("retains dispatch uncertainty and replays only through Q26", async () => {
		const agentDir = await temp();
		let dispatches = 0;
		let reconciles = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: true as const,
					proof: {
						substrateKind: "headless" as const,
						providerIdentity: "flow-provider",
						pid: 998,
						processIncarnation: "inc-998",
					},
				}),
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async (input: SpawnRegistrationRequest) => ({
					ok: true as const,
					registration: {
						sessionId: input.childId,
						lifecycleRequestId: input.effectMarker,
						endpointGeneration: 1,
						pid: 998,
						processIncarnation: "inc-998",
						cwd: input.cwd,
						stateRoot: input.stateRoot,
					},
				}),
				dispatch: async () => {
					dispatches += 1;
					return { kind: "uncertain" as const };
				},
				reconcile: async () => {
					reconciles += 1;
					return { status: "terminal_ok" as const, commandId: "cmd-q26", turnId: "turn-q26", acceptedAt: 77 };
				},
			},
		});
		await broker.start();
		try {
			const first = await broker.handleRequest("session.spawn", spawnInput(), "uncertain-key");
			expect(first).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(dispatches).toBe(1);
			// The uncertain claim is terminal for new task input; Q26 replay path is
			// exercised for dispatching claims via broker restart recovery below.
			const again = await broker.handleRequest("session.spawn", spawnInput("different-task"), "uncertain-key");
			expect(again).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(dispatches).toBe(1);
			expect(reconciles).toBe(0);
		} finally {
			await broker.stop();
		}
	});

	it("rejects before handoff, closes the substrate exactly, and stays terminal", async () => {
		const agentDir = await temp();
		let closes = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: true as const,
					proof: {
						substrateKind: "headless" as const,
						providerIdentity: "flow-provider",
						pid: 997,
						processIncarnation: "inc-997",
					},
				}),
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => {
					closes += 1;
					return { ok: true };
				},
			},
			spawnPromptLayer: {
				awaitRegistration: async (input: SpawnRegistrationRequest) => ({
					ok: true as const,
					registration: {
						sessionId: input.childId,
						lifecycleRequestId: input.effectMarker,
						endpointGeneration: 1,
						pid: 997,
						processIncarnation: "inc-997",
						cwd: input.cwd,
						stateRoot: input.stateRoot,
					},
				}),
				dispatch: async () => ({ kind: "pre_send_rejected" as const }),
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const first = await broker.handleRequest("session.spawn", spawnInput(), "rejected-key");
			expect(first).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
			expect(closes).toBe(1);
			expect((await latestClaim(agentDir))?.state).toBe("pre_send_rejected");
			const replay = await broker.handleRequest("session.spawn", spawnInput(), "rejected-key");
			expect(replay).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
			expect(closes).toBe(1);
		} finally {
			await broker.stop();
		}
	});

	it("closes the launched substrate when child registration never arrives", async () => {
		const agentDir = await temp();
		let closes = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: true as const,
					proof: {
						substrateKind: "headless" as const,
						providerIdentity: "leak-provider",
						pid: 993,
						processIncarnation: "inc-993",
					},
				}),
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => {
					closes += 1;
					return { ok: true };
				},
			},
			spawnPromptLayer: {
				// Registration never arrives: no authority row is written, so nothing
				// else would ever reap this substrate.
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => ({ kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 }),
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const response = await broker.handleRequest("session.spawn", spawnInput(), "leak-key");
			expect(response).toMatchObject({
				ok: false,
				error: { code: "spawn_failed", details: { code: "child_registration_timeout" } },
			});
			expect(closes).toBe(1);
			expect((await latestClaim(agentDir))?.state).toBe("pre_send_rejected");
			const replay = await broker.handleRequest("session.spawn", spawnInput(), "leak-key");
			expect(replay).toMatchObject({
				ok: false,
				error: { code: "spawn_failed", details: { code: "child_registration_timeout" } },
			});
			expect(closes).toBe(1);
		} finally {
			await broker.stop();
		}
	});

	for (const host of [
		"ready",
		"ready-stalled",
		"ready-uncommitted",
		"failed",
		"silent",
		"ready-then-failed",
		"failed-late",
		"revoked",
	] as const) {
		it(`settles a registration observed after the deadline on the host's own verdict: ${host}`, async () => {
			// The registration layer may return a read that began in time after the
			// clock passed the deadline (the macOS child_registration_timeout report:
			// host registered at +1.9 s of 8 s). The flow driver must not discard that
			// host on the clock alone, but past the deadline the host may already be
			// rolling back, so admission needs its startup commit.
			const agentDir = await temp();
			const incarnation = processIncarnation(process.pid);
			if (!incarnation) throw new Error("test process incarnation is unavailable");
			let closes = 0;
			let dispatches = 0;
			let deadlineAt = 0;
			// A synchronous broker stall (the tmux probing named in the incident)
			// lands inside the late verdict, after its first readiness read began.
			let stallArmed = false;
			const realIncarnation = incarnationModule.processIncarnation;
			const incarnationSpy = spyOn(incarnationModule, "processIncarnation").mockImplementation((pid, options) => {
				if (stallArmed) {
					stallArmed = false;
					Bun.sleepSync(250);
				}
				return realIncarnation(pid, options);
			});
			const broker = new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: {
					launch: async () => ({
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "late-observer-provider",
							pid: process.pid,
							processIncarnation: incarnation,
						},
					}),
					verify: async () => "verified" as const,
					resolveLifecycleOwner: resolveFakeLifecycleOwner,
					close: async () => {
						closes += 1;
						return { ok: true };
					},
				},
				spawnPromptLayer: {
					awaitRegistration: async (input: SpawnRegistrationRequest) => {
						deadlineAt = input.deadlineAt;
						const writeFailure = () =>
							writeSessionLifecycleFailure(
								input.stateRoot,
								input.childId,
								input.effectMarker,
								{ phase: "startup", reason: "pending", message: "readiness cutoff" },
								{
									endpointGeneration: null,
									fenced: true,
									runtimeRemoved: true,
									hostStopped: true,
									brokerRegistrationReleased: true,
								},
								undefined,
								incarnation,
								process.pid,
							);
						const commitStartup = () =>
							writeSessionLifecycleStartupCommit(input.stateRoot, input.childId, input.effectMarker);
						if (host === "ready-stalled") {
							await writeSessionLifecycleReady(input.stateRoot, input.childId, input.effectMarker);
							await commitStartup();
							stallArmed = true;
						}
						if (host === "ready" || host === "ready-uncommitted" || host === "ready-then-failed")
							await writeSessionLifecycleReady(input.stateRoot, input.childId, input.effectMarker);
						if (host === "ready") await commitStartup();
						if (host === "failed" || host === "ready-then-failed") await writeFailure();
						if (host === "revoked") {
							// The host published readiness, then revoked it at its cutoff.
							let revoke: (() => Promise<boolean>) | undefined;
							await writeSessionLifecycleReady(
								input.stateRoot,
								input.childId,
								input.effectMarker,
								() => true,
								captured => {
									revoke = captured;
								},
							);
							expect(await revoke?.()).toBe(true);
						}
						if (host === "failed-late")
							// The host's failure receipt lands only after the late path started polling.
							setTimeout(() => void writeFailure(), Math.max(0, input.deadlineAt - Date.now()) + 200);
						// The stalled case returns past termination start, so only an
						// unconditional confirming read can still admit it.
						await Bun.sleep(Math.max(0, input.deadlineAt - Date.now()) + (host === "ready-stalled" ? 1_500 : 50));
						return {
							ok: true as const,
							registration: {
								sessionId: input.childId,
								lifecycleRequestId: input.effectMarker,
								endpointGeneration: 1,
								pid: process.pid,
								processIncarnation: incarnation,
								cwd: input.cwd,
								stateRoot: input.stateRoot,
							},
						};
					},
					dispatch: async () => {
						dispatches += 1;
						return {
							kind: "accepted" as const,
							commandId: "cmd-late",
							turnId: "turn-late",
							acceptedAt: Date.now(),
						};
					},
					reconcile: async () => ({ status: "unknown" as const }),
				},
			});
			await broker.start();
			try {
				const response = await broker.handleRequest(
					"session.spawn",
					{ ...spawnInput(), cwd: agentDir },
					`late-observer-${host}`,
				);
				expect(Date.now()).toBeGreaterThan(deadlineAt);
				const claim = await latestClaim(agentDir);
				if (host === "ready" || host === "ready-stalled") {
					expect(response).toMatchObject({ ok: true });
					expect(dispatches).toBe(1);
					expect(closes).toBe(0);
					expect(claim?.state).toBe("accepted");
					return;
				}
				expect(response).toMatchObject({
					ok: false,
					error: {
						code: "spawn_failed",
						details: {
							code:
								host === "silent" || host === "revoked" || host === "ready-uncommitted"
									? "child_registration_timeout"
									: "child_registration_failed",
						},
					},
				});
				expect(dispatches).toBe(0);
				expect(closes).toBe(1);
				expect(claim?.state).toBe("pre_send_rejected");
				expect(claim?.seed).toBeUndefined();
				if (host === "silent" || host === "revoked" || host === "ready-uncommitted")
					expect(claim?.failure?.message).toContain("did not confirm readiness");
			} finally {
				incarnationSpy.mockRestore();
				await broker.stop();
			}
		}, 20_000);
	}

	// Incident magnitude: in the latest macOS report the host registered at +5.9 s
	// of the 8 s budget (2.1 s left) and the broker rejected it about 3.7 s past
	// the deadline; earlier reports came back 4 s and 8.7 s late.
	for (const path_ of ["late-read", "recheck"] as const) {
		for (const readiness of [true, false] as const) {
			it(`${readiness ? "admits" : "refuses"} a host registered 2.1 s before and observed 3.7 s past the deadline (${path_}, readiness and startup commit ${readiness ? "published" : "absent"})`, async () => {
				const agentDir = await temp();
				const incarnation = processIncarnation(process.pid);
				if (!incarnation) throw new Error("test process incarnation is unavailable");
				let closes = 0;
				let dispatches = 0;
				let calls = 0;
				let deadlineAt = 0;
				let registeredAt: number | undefined;
				const wallNow = Date.now.bind(Date);
				using clock = spyOn(Date, "now");
				let brokerRef: Broker | undefined;
				const broker = new Broker({
					agentDir,
					masterCapabilityVerifier: verifier,
					spawnSubstrateProvider: {
						launch: async () => ({
							ok: true as const,
							proof: {
								substrateKind: "headless" as const,
								providerIdentity: "incident-provider",
								pid: process.pid,
								processIncarnation: incarnation,
							},
						}),
						verify: async () => "verified" as const,
						resolveLifecycleOwner: resolveFakeLifecycleOwner,
						close: async () => {
							closes += 1;
							return { ok: true };
						},
					},
					spawnPromptLayer: {
						awaitRegistration: async (input: SpawnRegistrationRequest) => {
							calls += 1;
							if (calls > 1) {
								// The post-deadline recheck runs the real registration reader
								// against the broker's own index, where the host row now exists.
								if (!brokerRef) throw new Error("broker not set");
								return await awaitSpawnHostRegistration(brokerRef.index, input);
							}
							deadlineAt = input.deadlineAt;
							// Pin publication to the incident timeline. A delayed timer must not turn
							// a timely registration into a late one on a busy runner.
							clock.mockReturnValue(input.deadlineAt - 2_100);
							const host = await new SessionIndex(agentDir).open();
							await host.append({
								type: "host_registered",
								sessionId: input.childId,
								locator: await resolveSessionLocator(input.cwd, input.stateRoot),
								endpointGeneration: 1,
								pid: process.pid,
								processIncarnation: incarnation,
								hostIncarnation: incarnation,
								lifecycleRequestId: input.effectMarker,
							});
							if (readiness) {
								await writeSessionLifecycleReady(input.stateRoot, input.childId, input.effectMarker);
								await writeSessionLifecycleStartupCommit(input.stateRoot, input.childId, input.effectMarker);
							}
							registeredAt = Date.now();
							// Resume a ticking clock just past the 3.7 s overrun for the real reader.
							const offset = input.deadlineAt + 3_701 - wallNow();
							clock.mockImplementation(() => wallNow() + offset);
							if (path_ === "recheck") return { ok: false as const, reason: "inconclusive" as const };
							return {
								ok: true as const,
								registration: {
									sessionId: input.childId,
									lifecycleRequestId: input.effectMarker,
									endpointGeneration: 1,
									pid: process.pid,
									processIncarnation: incarnation,
									cwd: input.cwd,
									stateRoot: input.stateRoot,
								},
							};
						},
						dispatch: async () => {
							dispatches += 1;
							return {
								kind: "accepted" as const,
								commandId: "cmd-incident",
								turnId: "turn-incident",
								acceptedAt: Date.now(),
							};
						},
						reconcile: async () => ({ status: "unknown" as const }),
					},
				});
				brokerRef = broker;
				await broker.start();
				try {
					const response = await broker.handleRequest(
						"session.spawn",
						{ ...spawnInput(), cwd: agentDir },
						`incident-${path_}-${readiness}`,
					);
					expect(registeredAt).toBe(deadlineAt - 2_100);
					expect(Date.now()).toBeGreaterThan(deadlineAt + 3_700);
					const claim = await latestClaim(agentDir);
					// Without published readiness there is no post-deadline recheck.
					expect(calls).toBe(path_ === "recheck" && readiness ? 2 : 1);
					if (readiness) {
						expect(response).toMatchObject({ ok: true });
						expect(dispatches).toBe(1);
						expect(closes).toBe(0);
						expect(claim?.state).toBe("accepted");
						return;
					}
					expect(response).toMatchObject({
						ok: false,
						error: { code: "spawn_failed", details: { code: "child_registration_timeout" } },
					});
					expect(dispatches).toBe(0);
					expect(closes).toBe(1);
					expect(claim?.state).toBe("pre_send_rejected");
					expect(claim?.seed).toBeUndefined();
				} finally {
					await broker.stop();
				}
			}, 40_000);
		}
	}

	// 8.7 s is the largest reported overrun (incident 6dc4dc3b): the global index
	// lock was released only then, after an 8 s recheck window had already closed.
	for (const { overrunMs, readiness } of [
		{ overrunMs: 3_700, readiness: true },
		{ overrunMs: 3_700, readiness: false },
		{ overrunMs: 8_700, readiness: true },
	] as const) {
		it(`${readiness ? "admits" : "refuses"} a timely host when the index lock is held until ${overrunMs / 1_000} s past the deadline (real reader, readiness and startup commit ${readiness ? "published" : "absent"})`, async () => {
			const agentDir = await temp();
			const incarnation = processIncarnation(process.pid);
			if (!incarnation) throw new Error("test process incarnation is unavailable");
			let closes = 0;
			let dispatches = 0;
			let calls = 0;
			let deadlineAt = 0;
			let holder: Promise<void> | undefined;
			let brokerRef: Broker | undefined;
			const broker = new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: {
					launch: async () => ({
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "lock-incident-provider",
							pid: process.pid,
							processIncarnation: incarnation,
						},
					}),
					verify: async () => "verified" as const,
					resolveLifecycleOwner: resolveFakeLifecycleOwner,
					close: async () => {
						closes += 1;
						return { ok: true };
					},
				},
				spawnPromptLayer: {
					awaitRegistration: async (input: SpawnRegistrationRequest) => {
						calls += 1;
						if (!brokerRef) throw new Error("broker not set");
						if (calls === 1) {
							deadlineAt = input.deadlineAt;
							await Bun.sleep(Math.max(0, input.deadlineAt - 2_100 - Date.now()));
							const host = await new SessionIndex(agentDir).open();
							await host.append({
								type: "host_registered",
								sessionId: input.childId,
								locator: await resolveSessionLocator(input.cwd, input.stateRoot),
								endpointGeneration: 1,
								pid: process.pid,
								processIncarnation: incarnation,
								hostIncarnation: incarnation,
								lifecycleRequestId: input.effectMarker,
							});
							if (readiness) {
								await writeSessionLifecycleReady(input.stateRoot, input.childId, input.effectMarker);
								await writeSessionLifecycleStartupCommit(input.stateRoot, input.childId, input.effectMarker);
							}
							// Another process holds the machine-global index lock from before
							// the broker can read the row until the overrun past the deadline.
							const acquired = Promise.withResolvers<void>();
							holder = withFileLock(path.join(agentDir, "sdk", "sessions", "index.jsonl"), async () => {
								acquired.resolve();
								await Bun.sleep(Math.max(0, input.deadlineAt - Date.now()) + overrunMs);
							});
							await acquired.promise;
						}
						return await awaitSpawnHostRegistration(brokerRef.index, input);
					},
					dispatch: async () => {
						dispatches += 1;
						return {
							kind: "accepted" as const,
							commandId: "cmd-lock",
							turnId: "turn-lock",
							acceptedAt: Date.now(),
						};
					},
					reconcile: async () => ({ status: "unknown" as const }),
				},
			});
			brokerRef = broker;
			await broker.start();
			try {
				const response = await broker.handleRequest(
					"session.spawn",
					{ ...spawnInput(), cwd: agentDir },
					`lock-incident-${overrunMs}-${readiness}`,
				);
				const answeredAt = Date.now();
				await holder;
				const claim = await latestClaim(agentDir);
				if (readiness) {
					// Admission must come from the read after the lock was released.
					expect(answeredAt).toBeGreaterThanOrEqual(deadlineAt + overrunMs);
					expect(calls).toBe(2);
					expect(response).toMatchObject({ ok: true });
					expect(dispatches).toBe(1);
					expect(closes).toBe(0);
					expect(claim?.state).toBe("accepted");
					return;
				}
				expect(calls).toBe(1);
				expect(response).toMatchObject({
					ok: false,
					error: { code: "spawn_failed", details: { code: "child_registration_timeout" } },
				});
				expect(claim?.failure?.message).toContain("could not be observed");
				expect(dispatches).toBe(0);
				expect(closes).toBe(1);
				expect(claim?.state).toBe("pre_send_rejected");
				expect(claim?.seed).toBeUndefined();
			} finally {
				await holder;
				await broker.stop();
			}
		}, 40_000);
	}

	// The recheck may last 20 s, but only a live, ready host behind a held lock
	// should wait for it. `dead-owner` and `failure-receipt` decide the refusal
	// mid-recheck while the lock is still held; the broker must answer within a
	// few polls, not at lock release or the recheck bound.
	// `unregistered-then-receipt` is a host rolling back in its real order
	// (unregister, then the failure receipt): the lock is released at +1 s, the
	// first recheck read sees the unregistered row before the receipt exists
	// (+1.8 s), and the refusal must wait for and report the receipt, not a timeout.
	for (const outcome of ["dead-owner", "failure-receipt", "unregistered-then-receipt"] as const) {
		it(`ends the post-deadline recheck early on a ${outcome}`, async () => {
			const agentDir = await temp();
			const incarnation = processIncarnation(process.pid);
			if (!incarnation) throw new Error("test process incarnation is unavailable");
			const unregistered = outcome === "unregistered-then-receipt";
			const lockHeldPastDeadlineMs = unregistered ? 1_000 : 10_000;
			const decidedPastDeadlineMs = unregistered ? 1_800 : 1_000;
			let closes = 0;
			let dispatches = 0;
			let calls = 0;
			let deadlineAt = 0;
			let ownerDead = false;
			let holder: Promise<void> | undefined;
			let decision: Promise<void> | undefined;
			let brokerRef: Broker | undefined;
			const broker = new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: {
					launch: async () => ({
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "early-exit-provider",
							pid: process.pid,
							processIncarnation: incarnation,
						},
					}),
					verify: async () => "verified" as const,
					resolveLifecycleOwner: resolveFakeLifecycleOwner,
					close: async () => {
						closes += 1;
						return { ok: true };
					},
				},
				spawnPromptLayer: {
					awaitRegistration: async (input: SpawnRegistrationRequest) => {
						calls += 1;
						if (!brokerRef) throw new Error("broker not set");
						if (calls === 1) {
							deadlineAt = input.deadlineAt;
							await Bun.sleep(Math.max(0, input.deadlineAt - 2_100 - Date.now()));
							const host = await new SessionIndex(agentDir).open();
							const registration = {
								type: "host_registered" as const,
								sessionId: input.childId,
								locator: await resolveSessionLocator(input.cwd, input.stateRoot),
								endpointGeneration: 1,
								pid: process.pid,
								processIncarnation: incarnation,
								hostIncarnation: incarnation,
								lifecycleRequestId: input.effectMarker,
							};
							await host.append(registration);
							await writeSessionLifecycleReady(input.stateRoot, input.childId, input.effectMarker);
							await writeSessionLifecycleStartupCommit(input.stateRoot, input.childId, input.effectMarker);
							// The host's row no longer matches once it unregisters.
							if (unregistered) await host.append({ ...registration, type: "host_unregistered" });
							const acquired = Promise.withResolvers<void>();
							holder = withFileLock(path.join(agentDir, "sdk", "sessions", "index.jsonl"), async () => {
								acquired.resolve();
								await Bun.sleep(Math.max(0, input.deadlineAt - Date.now()) + lockHeldPastDeadlineMs);
							});
							await acquired.promise;
							const { stateRoot, childId, effectMarker } = input;
							decision = (async () => {
								await Bun.sleep(Math.max(0, deadlineAt - Date.now()) + decidedPastDeadlineMs);
								if (outcome === "dead-owner") {
									ownerDead = true;
									return;
								}
								await writeSessionLifecycleFailure(
									stateRoot,
									childId,
									effectMarker,
									{ phase: "startup", reason: "failed", message: "host failed after readiness" },
									{
										endpointGeneration: 1,
										fenced: true,
										runtimeRemoved: true,
										hostStopped: true,
										brokerRegistrationReleased: true,
									},
									undefined,
									incarnation,
									process.pid,
								);
							})();
						}
						return await awaitSpawnHostRegistration(brokerRef.index, input);
					},
					dispatch: async () => {
						dispatches += 1;
						return {
							kind: "accepted" as const,
							commandId: "cmd-early-exit",
							turnId: "turn-early-exit",
							acceptedAt: Date.now(),
						};
					},
					reconcile: async () => ({ status: "unknown" as const }),
				},
			});
			brokerRef = broker;
			// The owner process provably exits: its pid now names a different, readable
			// incarnation (pid reuse), both through the broker's incarnation seam and
			// through the tri-state OS observer the recheck decides on. The index's own
			// liveness probe still sees this live test process.
			setProcessIncarnationForTest(broker, pid =>
				ownerDead && pid === process.pid ? "replaced-incarnation" : processIncarnation(pid),
			);
			const realObserve = incarnationModule.observeProcessIncarnation;
			const observeSpy = spyOn(incarnationModule, "observeProcessIncarnation").mockImplementation((pid, options) =>
				ownerDead && pid === process.pid
					? { status: "present", incarnation: "replaced-incarnation" }
					: realObserve(pid, options),
			);
			await broker.start();
			try {
				const response = await broker.handleRequest(
					"session.spawn",
					{ ...spawnInput(), cwd: agentDir },
					`early-exit-${outcome}`,
				);
				const answeredAt = Date.now();
				await decision;
				await holder;
				const claim = await latestClaim(agentDir);
				expect(calls).toBe(2);
				// Decided at +1 s, before the lock release (+10 s) and the recheck bound
				// (+21 s). For an unregistered row the decision is the receipt at +1.8 s,
				// after the lock release (+1 s): the row alone must not settle the refusal.
				expect(answeredAt).toBeGreaterThan(deadlineAt + decidedPastDeadlineMs);
				expect(answeredAt).toBeLessThan(deadlineAt + decidedPastDeadlineMs + 3_000);
				expect(response).toMatchObject({
					ok: false,
					error: {
						code: "spawn_failed",
						details: {
							code: outcome === "dead-owner" ? "child_registration_timeout" : "child_registration_failed",
						},
					},
				});
				expect(dispatches).toBe(0);
				expect(closes).toBe(1);
				expect(claim?.state).toBe("pre_send_rejected");
				expect(claim?.seed).toBeUndefined();
			} finally {
				await decision;
				await holder;
				setProcessIncarnationForTest(broker, undefined);
				observeSpy.mockRestore();
				await broker.stop();
			}
		}, 40_000);
	}

	// The recheck's decision probe can validate an exact-launch failure receipt and
	// then lose it: lifecycle publication removes the staging link before it
	// promotes the receipt and fences the promotion, so an ordinary read becomes
	// unavailable while `hasSessionLifecycleFailureEvidence` still sees the
	// durable artifact and the owner stays live. The evidence already proved an
	// exact-launch startup failure, so the refusal must report that receipt
	// instead of re-deriving a timeout from the now-fenced read.
	it("reports the failure receipt that decided the recheck after the receipt becomes unreadable", async () => {
		const agentDir = await temp();
		const incarnation = processIncarnation(process.pid);
		if (!incarnation) throw new Error("test process incarnation is unavailable");
		const owner = { pid: process.pid, incarnation };
		const failure = {
			phase: "startup" as const,
			reason: "failed" as const,
			message: "host failed after readiness",
		};
		const rollback = {
			endpointGeneration: 1,
			fenced: true,
			runtimeRemoved: true,
			hostStopped: true,
			brokerRegistrationReleased: true,
		};
		let calls = 0;
		let firstDeadlineAt = 0;
		let recheckDeadlineAt = 0;
		let recheckSeamUsed = false;
		let dispatches = 0;
		let verifies = 0;
		let closes = 0;
		let closedProof: SpawnSubstrateProof | undefined;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: true as const,
					proof: {
						substrateKind: "headless" as const,
						providerIdentity: "receipt-decides-provider",
						pid: process.pid,
						processIncarnation: incarnation,
					},
				}),
				verify: async () => {
					verifies += 1;
					return "verified" as const;
				},
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async proof => {
					closes += 1;
					closedProof = proof;
					return { ok: true };
				},
			},
			spawnPromptLayer: {
				awaitRegistration: async (input: SpawnRegistrationRequest) => {
					calls += 1;
					if (calls === 1) {
						firstDeadlineAt = input.deadlineAt;
						// No registration row is observed before the deadline, but the host is
						// live and published readiness, so the broker takes the single
						// post-deadline recheck.
						await writeSessionLifecycleReady(input.stateRoot, input.childId, input.effectMarker);
						return { ok: false as const, reason: "inconclusive" as const };
					}
					const recheck = input.recheck;
					if (!recheck) throw new Error("post-deadline recheck seam was not supplied");
					recheckSeamUsed = true;
					recheckDeadlineAt = input.deadlineAt;
					const { stateRoot, childId, effectMarker } = input;
					const expected = { pid: owner.pid, incarnation: owner.incarnation, effectMarker };
					const failurePath = path.join(stateRoot, "sdk", `${childId}.lifecycle.failure.${effectMarker}.json`);

					// Evidence from another host (same request, different pid/incarnation) and
					// from a previous launch (different effect marker) must not decide this
					// refusal, even though the bytes sit at the exact launch's receipt path.
					await writeSessionLifecycleFailure(
						stateRoot,
						childId,
						effectMarker,
						failure,
						rollback,
						undefined,
						`${incarnation}-other`,
						owner.pid + 1,
					);
					expect(await recheck.decided()).toBe(false);
					expect(await readSessionLifecycleFailure(stateRoot, childId, expected)).toBeUndefined();
					await fs.rm(failurePath);

					const staleMarker = "previous-launch-marker";
					await writeSessionLifecycleFailure(
						stateRoot,
						childId,
						staleMarker,
						failure,
						rollback,
						undefined,
						incarnation,
						owner.pid,
					);
					await fs.copyFile(
						path.join(stateRoot, "sdk", `${childId}.lifecycle.failure.${staleMarker}.json`),
						failurePath,
					);
					expect(await recheck.decided()).toBe(false);
					expect(await readSessionLifecycleFailure(stateRoot, childId, expected)).toBeUndefined();
					await fs.rm(failurePath);

					// The exact launch's real receipt decides the recheck while it is readable.
					await writeSessionLifecycleFailure(
						stateRoot,
						childId,
						effectMarker,
						failure,
						rollback,
						undefined,
						incarnation,
						owner.pid,
					);
					expect(await readSessionLifecycleFailure(stateRoot, childId, expected)).toMatchObject({
						phase: "startup",
						reason: "failed",
					});
					expect(await recheck.decided()).toBe(true);

					// Publication then fences the same receipt: the evidence is durable and
					// the owner is still alive, but an ordinary read no longer sees it.
					const receipt = await Bun.file(failurePath).text();
					await fs.writeFile(
						`${failurePath}.promoting`,
						canonicalJson({
							pid: owner.pid,
							effectMarker,
							incarnation: owner.incarnation,
							artifactDigest: createHash("sha256").update(receipt).digest("hex"),
						}),
					);
					expect(await readSessionLifecycleFailure(stateRoot, childId, expected)).toBeUndefined();
					expect(hasSessionLifecycleFailureEvidence(stateRoot, childId, expected)).toBe(true);
					expect(processIncarnation(owner.pid)).toBe(incarnation);
					return { ok: false as const, reason: "inconclusive" as const };
				},
				dispatch: async () => {
					dispatches += 1;
					return {
						kind: "accepted" as const,
						commandId: "cmd-receipt",
						turnId: "turn-receipt",
						acceptedAt: Date.now(),
					};
				},
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const response = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), cwd: agentDir },
				"receipt-decides-recheck",
			);
			expect(calls).toBe(2);
			expect(recheckSeamUsed).toBe(true);
			expect(recheckDeadlineAt).toBeGreaterThan(firstDeadlineAt);
			expect(response).toMatchObject({
				ok: false,
				error: { code: "spawn_failed", details: { code: "child_registration_failed" } },
			});
			expect(dispatches).toBe(0);
			expect(verifies).toBe(1);
			expect(closes).toBe(1);
			expect(closedProof).toMatchObject({ pid: process.pid, processIncarnation: incarnation });
			const claim = await latestClaim(agentDir);
			expect(claim?.state).toBe("pre_send_rejected");
			expect(claim?.failure?.code).toBe("child_registration_failed");
			expect(claim?.seed).toBeUndefined();
		} finally {
			await broker.stop();
		}
	}, 15_000);

	// An unreadable incarnation is uncertain, not death: probes that cannot read
	// the owner while the lock is held must not end the recheck, and the host is
	// admitted once the lock is released.
	it("keeps the post-deadline recheck open while the owner incarnation is transiently unreadable", async () => {
		const agentDir = await temp();
		const incarnation = processIncarnation(process.pid);
		if (!incarnation) throw new Error("test process incarnation is unavailable");
		const lockHeldPastDeadlineMs = 3_000;
		let closes = 0;
		let dispatches = 0;
		let calls = 0;
		let deadlineAt = 0;
		let unreadableProbes = 0;
		let holder: Promise<void> | undefined;
		let brokerRef: Broker | undefined;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: true as const,
					proof: {
						substrateKind: "headless" as const,
						providerIdentity: "uncertain-owner-provider",
						pid: process.pid,
						processIncarnation: incarnation,
					},
				}),
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => {
					closes += 1;
					return { ok: true };
				},
			},
			spawnPromptLayer: {
				awaitRegistration: async (input: SpawnRegistrationRequest) => {
					calls += 1;
					if (!brokerRef) throw new Error("broker not set");
					if (calls === 1) {
						deadlineAt = input.deadlineAt;
						await Bun.sleep(Math.max(0, input.deadlineAt - 2_100 - Date.now()));
						const host = await new SessionIndex(agentDir).open();
						await host.append({
							type: "host_registered",
							sessionId: input.childId,
							locator: await resolveSessionLocator(input.cwd, input.stateRoot),
							endpointGeneration: 1,
							pid: process.pid,
							processIncarnation: incarnation,
							hostIncarnation: incarnation,
							lifecycleRequestId: input.effectMarker,
						});
						await writeSessionLifecycleReady(input.stateRoot, input.childId, input.effectMarker);
						await writeSessionLifecycleStartupCommit(input.stateRoot, input.childId, input.effectMarker);
						const acquired = Promise.withResolvers<void>();
						holder = withFileLock(path.join(agentDir, "sdk", "sessions", "index.jsonl"), async () => {
							acquired.resolve();
							await Bun.sleep(Math.max(0, input.deadlineAt - Date.now()) + lockHeldPastDeadlineMs);
						});
						await acquired.promise;
					}
					return await awaitSpawnHostRegistration(brokerRef.index, input);
				},
				dispatch: async () => {
					dispatches += 1;
					return {
						kind: "accepted" as const,
						commandId: "cmd-uncertain-owner",
						turnId: "turn-uncertain-owner",
						acceptedAt: Date.now(),
					};
				},
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		brokerRef = broker;
		// The OS observer cannot query the owner from 0.5 s to 2.5 s past the
		// deadline, inside the recheck and the lock hold (a Windows PID that fails
		// to open looks like this); it reads the owner again before the lock is
		// released. The broker's incarnation seam goes unreadable in the same window.
		const unreadable = (pid: number): boolean => {
			const sinceDeadline = Date.now() - deadlineAt;
			return pid === process.pid && deadlineAt > 0 && sinceDeadline > 500 && sinceDeadline < 2_500;
		};
		setProcessIncarnationForTest(broker, pid => (unreadable(pid) ? undefined : processIncarnation(pid)));
		const realObserve = incarnationModule.observeProcessIncarnation;
		const observeSpy = spyOn(incarnationModule, "observeProcessIncarnation").mockImplementation((pid, options) => {
			if (!unreadable(pid)) return realObserve(pid, options);
			unreadableProbes += 1;
			return { status: "unknown", reasonCode: "open_failed" };
		});
		await broker.start();
		try {
			const response = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), cwd: agentDir },
				"uncertain-owner",
			);
			const answeredAt = Date.now();
			await holder;
			const claim = await latestClaim(agentDir);
			expect(unreadableProbes).toBeGreaterThan(0);
			// Admitted by the read after the lock was released, not before.
			expect(answeredAt).toBeGreaterThanOrEqual(deadlineAt + lockHeldPastDeadlineMs);
			expect(calls).toBe(2);
			expect(response).toMatchObject({ ok: true });
			expect(dispatches).toBe(1);
			expect(closes).toBe(0);
			expect(claim?.state).toBe("accepted");
		} finally {
			await holder;
			setProcessIncarnationForTest(broker, undefined);
			observeSpy.mockRestore();
			await broker.stop();
		}
	}, 40_000);

	for (const scenario of [
		{ reason: "absent", message: "no registration row was observed" },
		{ reason: "mismatch", message: "did not match the launched host" },
		{ reason: "inconclusive", message: "could not be observed" },
		{ reason: undefined, message: "did not register before the bounded admission deadline" },
	] as const) {
		it(`reports a ${scenario.reason ?? "legacy"} registration miss distinctly and releases the child once`, async () => {
			const agentDir = await temp();
			let closes = 0;
			let dispatches = 0;
			const broker = new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: {
					launch: async () => ({
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "miss-provider",
							pid: 995,
							processIncarnation: "inc-995",
						},
					}),
					verify: async () => "verified" as const,
					resolveLifecycleOwner: resolveFakeLifecycleOwner,
					close: async () => {
						closes += 1;
						return { ok: true };
					},
				},
				spawnPromptLayer: {
					awaitRegistration: async () =>
						scenario.reason === undefined
							? { ok: false as const }
							: { ok: false as const, reason: scenario.reason },
					dispatch: async () => {
						dispatches += 1;
						return { kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 };
					},
					reconcile: async () => ({ status: "unknown" as const }),
				},
			});
			await broker.start();
			try {
				const response = await broker.handleRequest("session.spawn", spawnInput(), `miss-${scenario.reason}`);
				expect(response).toMatchObject({
					ok: false,
					error: { code: "spawn_failed", details: { code: "child_registration_timeout" } },
				});
				expect(dispatches).toBe(0);
				expect(closes).toBe(1);
				const claim = await latestClaim(agentDir);
				expect(claim?.state).toBe("pre_send_rejected");
				expect(claim?.failure?.code).toBe("child_registration_timeout");
				expect(claim?.failure?.message).toContain(scenario.message);
				expect(claim?.seed).toBeUndefined();
			} finally {
				await broker.stop();
			}
		});
	}

	it("re-drives an uncertain registration to a deterministic failure on retry", async () => {
		const agentDir = await temp();
		let verifyCalls = 0;
		let closeCalls = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: true as const,
					proof: {
						substrateKind: "headless" as const,
						providerIdentity: "retry-provider",
						pid: 992,
						processIncarnation: "inc-992",
					},
				}),
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				// Live through the failed close and its absence re-check; gone by the retry.
				verify: async () => {
					verifyCalls += 1;
					return verifyCalls <= 2 ? ("verified" as const) : ("gone" as const);
				},
				close: async () => {
					closeCalls += 1;
					return { ok: false, code: "close_pending" };
				},
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => ({ kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 }),
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const first = await broker.handleRequest("session.spawn", spawnInput(), "retry-registration-key");
			expect(first).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(verifyCalls).toBe(2);
			expect(closeCalls).toBe(1);
			expect(await latestClaim(agentDir)).toMatchObject({
				state: "uncertain",
				failure: { code: "child_registration_release_unproven" },
				substrateProof: { providerIdentity: "retry-provider" },
			});
			const retry = await broker.handleRequest("session.spawn", spawnInput(), "retry-registration-key");
			expect(retry).toMatchObject({
				ok: false,
				error: { code: "spawn_failed", details: { code: "child_registration_reconciled_failed" } },
			});
			expect(verifyCalls).toBe(3);
			expect(closeCalls).toBe(1);
		} finally {
			await broker.stop();
		}
	});

	it("treats a partially populated endpoint pin as missing authority", async () => {
		const agentDir = await temp();
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const mac = `${"c".repeat(63)}d`;
		const owner = await store.claimOrJoin("partial", mac);
		if (owner.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("partial", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "child-partial",
		});
		const at = Date.now();
		// Identity fields present, locator legs absent: exactly the shape an earlier
		// generation wrote. Generation plus pid is collidable across workspaces, so
		// this must NOT be usable as a pin.
		await store.persistTransition("partial", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "child-partial",
			authority: {
				version: 1,
				authorityId: "authority-partial",
				claimId: owner.claim.claimId,
				childId: "child-partial",
				ownerSessionId: "master-flow",
				lifecycleIdentity: "partial",
				substrateKind: "headless",
				providerIdentity: "p",
				pid: 976,
				processIncarnation: "inc-976",
				endpointGeneration: 5,
				endpointPid: 976,
				endpointIncarnation: "inc-976",
				closeState: "active",
				createdAt: at,
				updatedAt: at,
			},
		});
		await store.releaseOwner("partial");
		let dispatches = 0;
		let reconciles = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				launch: async () => ({
					ok: false as const,
					code: "substrate_unavailable" as const,
					message: "no relaunch",
				}),
				verify: async () => "verified" as const,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => {
					dispatches += 1;
					return { kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 };
				},
				reconcile: async () => {
					reconciles += 1;
					return { status: "terminal_ok" as const, commandId: "c", turnId: "t" };
				},
			},
		});
		await broker.start();
		try {
			const after = new SpawnAuthorityStore(agentDir, brokerKey);
			await after.open();
			// The row still reopens; it just never recovers into a seed handoff.
			expect(after.claim("partial")?.state).toBe("uncertain");
			expect(dispatches).toBe(0);
			expect(reconciles).toBe(0);
		} finally {
			await broker.stop();
		}
	});

	it("refuses a foreign workspace endpoint whose generation and pid collide", async () => {
		const agentDir = await temp();
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const mac = `${"b".repeat(63)}c`;
		const owner = await store.claimOrJoin("collide", mac);
		if (owner.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("collide", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "child-collide",
		});
		const at = Date.now();
		await store.persistTransition("collide", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "child-collide",
			authority: {
				version: 1,
				authorityId: "authority-collide",
				claimId: owner.claim.claimId,
				childId: "child-collide",
				ownerSessionId: "master-flow",
				lifecycleIdentity: "collide",
				substrateKind: "headless",
				providerIdentity: "p",
				pid: 977,
				processIncarnation: "inc-977",
				endpointGeneration: 3,
				endpointPid: 977,
				endpointIncarnation: "inc-977",
				// The workspace is part of the pin; a colliding pid elsewhere must fail.
				endpointCwd: "/expected/workspace",
				endpointStateRoot: "/expected/workspace/.gjc/state",
				closeState: "active",
				createdAt: at,
				updatedAt: at,
			},
		});
		const reopened = new SpawnAuthorityStore(agentDir, brokerKey);
		await reopened.open();
		const pin = reopened.authority("collide");
		expect(pin?.endpointCwd).toBe("/expected/workspace");
		expect(pin?.endpointGeneration).toBe(3);
		// The strict validator accepts the locator fields and still rejects unknown keys.
		expect(isSpawnClaimV2(reopened.claim("collide"))).toBe(true);
	});

	it("pins Q26 replay and refuses a mismatched clientRef", async () => {
		const agentDir = await temp();
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const mac = `${"a".repeat(63)}b`;
		const owner = await store.claimOrJoin("q26-pin", mac);
		if (owner.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("q26-pin", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "child-q26",
		});
		const at = Date.now();
		await store.persistTransition("q26-pin", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "child-q26",
			authority: {
				version: 1,
				authorityId: "authority-q26",
				claimId: owner.claim.claimId,
				childId: "child-q26",
				ownerSessionId: "master-flow",
				lifecycleIdentity: "q26-pin",
				substrateKind: "headless",
				providerIdentity: "p",
				pid: 978,
				processIncarnation: "inc-978",
				endpointGeneration: 4,
				endpointPid: 978,
				endpointIncarnation: "inc-978",
				endpointCwd: "/pinned/workspace-978",
				endpointStateRoot: "/pinned/workspace-978/.gjc/state",
				closeState: "active",
				createdAt: at,
				updatedAt: at,
			},
		});
		const seed: SeedDeliveryV2 = { version: 2, phase: "prepared", clientRef: "stored-client-ref" };
		await store.persistTransition("q26-pin", {
			claimId: owner.claim.claimId,
			from: "authority_active",
			to: "seed_prepared",
			seed,
		});
		const lease = (await store.claimOrJoin("q26-pin", mac)) as { claim: SpawnClaimV2 };
		await store.persistTransition("q26-pin", {
			claimId: owner.claim.claimId,
			from: "seed_prepared",
			to: "dispatching",
			leaseEpoch: lease.claim.preSendLease?.epoch ?? "",
			seed: { ...seed, phase: "dispatching" },
		});
		await store.releaseOwner("q26-pin");
		const seenPins: (undefined | { endpointGeneration: number; pid: number })[] = [];
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				launch: async () => ({
					ok: false as const,
					code: "substrate_unavailable" as const,
					message: "no relaunch",
				}),
				verify: async () => "verified" as const,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => ({ kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 }),
				reconcile: async input => {
					seenPins.push(input.pinned);
					// Answer for a DIFFERENT correlation than the stored ref.
					return {
						status: "terminal_ok" as const,
						clientRef: "wrong-client-ref",
						commandId: "foreign-command",
						turnId: "foreign-turn",
					};
				},
			},
		});
		await broker.start();
		try {
			// The replay must carry the durable endpoint pin.
			expect(seenPins.length).toBeGreaterThan(0);
			expect(seenPins[0]).toMatchObject({ endpointGeneration: 4, pid: 978 });
			// A mismatched echoed clientRef must not bind foreign facts.
			const after = new SpawnAuthorityStore(agentDir, brokerKey);
			await after.open();
			const claim = after.claim("q26-pin");
			expect(claim?.state).not.toBe("accepted");
			expect(JSON.stringify(claim)).not.toContain("foreign-command");
			expect(JSON.stringify(claim)).not.toContain("foreign-turn");
		} finally {
			await broker.stop();
		}
	});

	it("fails a pre-pin legacy authority row closed instead of matching by session id", async () => {
		const agentDir = await temp();
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const mac = "f".repeat(64);
		const owner = await store.claimOrJoin("legacy-pin", mac);
		if (owner.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("legacy-pin", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "child-legacy",
		});
		const at = Date.now();
		// A row written before the endpoint pin existed: it must still REOPEN
		// (no whole-journal rejection) but must never recover by id alone.
		await store.persistTransition("legacy-pin", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "child-legacy",
			authority: {
				version: 1,
				authorityId: "authority-legacy",
				claimId: owner.claim.claimId,
				childId: "child-legacy",
				ownerSessionId: "master-flow",
				lifecycleIdentity: "legacy-pin",
				substrateKind: "headless",
				providerIdentity: "p",
				pid: 979,
				processIncarnation: "inc-979",
				closeState: "active",
				createdAt: at,
				updatedAt: at,
			},
		});
		const reopened = new SpawnAuthorityStore(agentDir, brokerKey);
		await reopened.open();
		expect(reopened.claim("legacy-pin")?.state).toBe("authority_active");
		expect(reopened.authority("legacy-pin")?.endpointGeneration).toBeUndefined();
		await store.releaseOwner("legacy-pin");
		let dispatches = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: false as const,
					code: "substrate_unavailable" as const,
					message: "no relaunch",
				}),
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => {
					dispatches += 1;
					return { kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 };
				},
				reconcile: async () => ({ status: "terminal_ok" as const, commandId: "c", turnId: "t" }),
			},
		});
		await broker.start();
		try {
			const after = new SpawnAuthorityStore(agentDir, brokerKey);
			await after.open();
			expect(after.claim("legacy-pin")?.state).toBe("uncertain");
			expect(dispatches).toBe(0);
		} finally {
			await broker.stop();
		}
	});

	it("refuses to seed a substrate that cannot be re-proven after restart", async () => {
		const agentDir = await temp();
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const mac = "d".repeat(64);
		const owner = await store.claimOrJoin("recover-mismatch", mac);
		if (owner.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("recover-mismatch", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "child-mismatch",
		});
		const at = Date.now();
		await store.persistTransition("recover-mismatch", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "child-mismatch",
			authority: {
				version: 1,
				authorityId: "authority-mismatch",
				claimId: owner.claim.claimId,
				childId: "child-mismatch",
				ownerSessionId: "master-flow",
				lifecycleIdentity: "recover-mismatch",
				substrateKind: "headless",
				providerIdentity: "flow-provider",
				pid: 994,
				processIncarnation: "inc-994",
				endpointGeneration: 1,
				endpointPid: 994,
				endpointIncarnation: "inc-994",
				endpointCwd: "/pinned/workspace-994",
				endpointStateRoot: "/pinned/workspace-994/.gjc/state",
				closeState: "active",
				createdAt: at,
				updatedAt: at,
			},
		});
		await store.releaseOwner("recover-mismatch");
		let verifyCalls = 0;
		let dispatches = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: false as const,
					code: "substrate_unavailable" as const,
					message: "no relaunch",
				}),
				verify: async () => {
					verifyCalls += 1;
					return "mismatch" as const;
				},
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => {
					dispatches += 1;
					return { kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 };
				},
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			// Startup recovery must re-prove the durable substrate; a mismatch retains
			// uncertainty instead of letting a recovery owner prompt a foreign child.
			expect(verifyCalls).toBeGreaterThan(0);
			const recovered = new SpawnAuthorityStore(agentDir, brokerKey);
			await recovered.open();
			expect(recovered.claim("recover-mismatch")?.state).toBe("uncertain");
			expect(dispatches).toBe(0);
		} finally {
			await broker.stop();
		}
	});

	it("recovers restart windows without a replacement child or second prompt", async () => {
		const agentDir = await temp();
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const mac = "c".repeat(64);
		// substrate_starting without exact proof: retained uncertainty.
		const starting = await store.claimOrJoin("recover-starting", mac);
		if (starting.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("recover-starting", {
			claimId: starting.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "child-starting",
		});
		// dispatching: Q26-only reconciliation to accepted.
		const dispatching = await store.claimOrJoin("recover-dispatching", mac);
		if (dispatching.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("recover-dispatching", {
			claimId: dispatching.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "child-dispatching",
		});
		const authorityNow = Date.now();
		await store.persistTransition("recover-dispatching", {
			claimId: dispatching.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "child-dispatching",
			authority: {
				version: 1,
				authorityId: "authority-dispatching",
				claimId: dispatching.claim.claimId,
				childId: "child-dispatching",
				ownerSessionId: "master-flow",
				lifecycleIdentity: "recover-dispatching",
				substrateKind: "headless",
				providerIdentity: "flow-provider",
				pid: 996,
				processIncarnation: "inc-996",
				// Endpoint identity proven at registration; recovery re-pins from it.
				endpointGeneration: 1,
				endpointPid: 996,
				endpointIncarnation: "inc-996",
				endpointCwd: "/pinned/workspace-996",
				endpointStateRoot: "/pinned/workspace-996/.gjc/state",
				closeState: "active",
				createdAt: authorityNow,
				updatedAt: authorityNow,
			},
		});
		const seed: SeedDeliveryV2 = { version: 2, phase: "prepared", clientRef: "client-ref-q26" };
		await store.persistTransition("recover-dispatching", {
			claimId: dispatching.claim.claimId,
			from: "authority_active",
			to: "seed_prepared",
			seed,
		});
		const prepared = (await store.claimOrJoin("recover-dispatching", mac)) as { kind: string; claim: SpawnClaimV2 };
		await store.persistTransition("recover-dispatching", {
			claimId: dispatching.claim.claimId,
			from: "seed_prepared",
			to: "dispatching",
			leaseEpoch: prepared.claim.preSendLease?.epoch ?? "",
			seed: { ...seed, phase: "dispatching" },
		});
		let launches = 0;
		let dispatchesAfterRestart = 0;
		const reconciled: string[] = [];
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => {
					launches += 1;
					return {
						ok: false as const,
						code: "substrate_unavailable" as const,
						message: "no launches during recovery",
					};
				},
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => {
					dispatchesAfterRestart += 1;
					return { kind: "uncertain" as const };
				},
				reconcile: async (input: { clientRef: string }) => {
					reconciled.push(input.clientRef);
					return {
						status: "terminal_ok" as const,
						commandId: "cmd-recovered",
						turnId: "turn-recovered",
						acceptedAt: 42,
					};
				},
			},
		});
		await broker.start();
		try {
			const recovered = new SpawnAuthorityStore(agentDir, brokerKey);
			await recovered.open();
			expect(recovered.claim("recover-starting")?.state).toBe("uncertain");
			const advanced = recovered.claim("recover-dispatching");
			expect(advanced?.state).toBe("accepted");
			expect(advanced?.seed).toMatchObject({
				phase: "accepted",
				clientRef: "client-ref-q26",
				commandId: "cmd-recovered",
				turnId: "turn-recovered",
			});
			expect(reconciled).toEqual(["client-ref-q26"]);
			expect(launches).toBe(0);
			expect(dispatchesAfterRestart).toBe(0);
		} finally {
			await broker.stop();
		}
	});

	it("cleans up an interrupted prepared worktree before closing the parent claim", async () => {
		const agentDir = await temp();
		const repoRoot = await temp();
		const git = (...args: string[]): string => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd: repoRoot,
				env: {
					...process.env,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.invalid",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.invalid",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
			return result.stdout.toString().trim();
		};
		git("init", "-q", "-b", "main");
		await Bun.write(path.join(repoRoot, "README.md"), "fixture\n");
		await Bun.write(path.join(repoRoot, ".gitignore"), "/.worktrees/\n");
		git("add", ".gitignore", "README.md");
		git("commit", "-q", "-m", "init");
		const baseRef = git("rev-parse", "HEAD");
		const branchName = "task-crash";
		const worktreePath = path.join(repoRoot, ".worktrees", branchName);
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const intent = {
			version: 1 as const,
			repoRoot: path.resolve(repoRoot),
			worktreePath: path.resolve(worktreePath),
			detached: false,
			baseRef,
			branchName,
			existedBefore: false,
			branchExistedBefore: false,
			ownershipProof: "worktree-crash-ownership-proof",
		};
		const owner = await store.claimOrJoin("worktree-crash", bindingMac, bindingMac, "parent-session", intent);
		if (owner.kind !== "owner") throw new Error("expected owner");
		expect(owner.claim.worktree).toEqual(intent);
		ensureLaunchWorktree({
			enabled: true,
			repoRoot: path.resolve(repoRoot),
			worktreePath: path.resolve(worktreePath),
			detached: false,
			baseRef,
			branchName,
			ownershipProof: intent.ownershipProof,
		});
		expect(await fs.stat(worktreePath)).toBeTruthy();
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: false as const,
					code: "substrate_unavailable" as const,
					message: "no relaunch",
				}),
				verify: async () => "gone" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => ({ kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 }),
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const recovered = new SpawnAuthorityStore(agentDir, brokerKey);
			await recovered.open();
			expect(recovered.claim("worktree-crash")?.state).toBe("closed");
			expect(await fs.stat(worktreePath).catch(() => null)).toBeNull();
			const branch = Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
				cwd: repoRoot,
			});
			expect(branch.exitCode).not.toBe(0);
		} finally {
			await broker.stop();
		}
	});

	it("leaves a matching worktree created by another owner untouched during prepared recovery", async () => {
		const agentDir = await temp();
		const repoRoot = await temp();
		const git = (...args: string[]): string => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd: repoRoot,
				env: {
					...process.env,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.invalid",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.invalid",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
			return result.stdout.toString().trim();
		};
		git("init", "-q", "-b", "main");
		await Bun.write(path.join(repoRoot, "README.md"), "fixture\n");
		await Bun.write(path.join(repoRoot, ".gitignore"), "/.worktrees/\n");
		git("add", ".gitignore", "README.md");
		git("commit", "-q", "-m", "init");
		const baseRef = git("rev-parse", "HEAD");
		const branchName = "task-other-owner";
		const worktreePath = path.join(repoRoot, ".worktrees", branchName);
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const ownershipProof = "claim-that-did-not-create-it-proof";
		const intent = {
			version: 1 as const,
			repoRoot: path.resolve(repoRoot),
			worktreePath: path.resolve(worktreePath),
			detached: false,
			baseRef,
			branchName,
			existedBefore: false,
			branchExistedBefore: false,
			ownershipProof,
		};
		const owner = await store.claimOrJoin("worktree-other-owner", bindingMac, bindingMac, "parent-session", intent);
		if (owner.kind !== "owner") throw new Error("expected owner");
		git("worktree", "add", "-q", "-b", branchName, worktreePath, baseRef);
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: false as const,
					code: "substrate_unavailable" as const,
					message: "no relaunch",
				}),
				verify: async () => "gone" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => ({ kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 }),
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const recovered = new SpawnAuthorityStore(agentDir, brokerKey);
			await recovered.open();
			// A foreign worktree cannot prove the claim's prepared backup was restored, so recovery
			// leaves the worktree untouched and retains the prepared claim fail-closed.
			expect(recovered.claim("worktree-other-owner")?.state).toBe("prepared");
			expect(await fs.stat(worktreePath)).toBeTruthy();
			const branch = Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
				cwd: repoRoot,
			});
			expect(branch.exitCode).toBe(0);
		} finally {
			await broker.stop();
		}
	});

	async function preparedWorktreeCase(name: string, options: { preseeded?: boolean } = {}) {
		const agentDir = await temp();
		const repoRoot = await temp();
		const git = (...args: string[]): string => {
			const result = Bun.spawnSync(["git", ...args], {
				cwd: repoRoot,
				env: {
					...process.env,
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.invalid",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.invalid",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
			return result.stdout.toString().trim();
		};
		git("init", "-q", "-b", "main");
		await Bun.write(path.join(repoRoot, "README.md"), "fixture\n");
		await Bun.write(path.join(repoRoot, ".gitignore"), "/.worktrees/\n");
		git("add", ".gitignore", "README.md");
		git("commit", "-q", "-m", "init");
		const baseRef = git("rev-parse", "HEAD");
		const worktreePath = path.join(repoRoot, ".worktrees", name);
		if (options.preseeded) {
			await fs.mkdir(path.join(worktreePath, ".gjc"), { recursive: true });
			await Bun.write(path.join(worktreePath, ".gjc", "config.json"), '{"session":"demo"}\n');
		}
		const ownershipProof = `${name}-ownership-proof`;
		const intent = {
			version: 1 as const,
			repoRoot: path.resolve(repoRoot),
			worktreePath: path.resolve(worktreePath),
			detached: false,
			baseRef,
			branchName: name,
			existedBefore: false,
			branchExistedBefore: false,
			ownershipProof,
		};
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const owner = await store.claimOrJoin(name, bindingMac, bindingMac, "parent-session", intent);
		if (owner.kind !== "owner") throw new Error("expected owner");
		const plan = {
			enabled: true as const,
			repoRoot: path.resolve(repoRoot),
			worktreePath: path.resolve(worktreePath),
			detached: false,
			baseRef,
			branchName: name,
			ownershipProof,
		};
		const makeBroker = () =>
			new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: {
					launch: async () => ({
						ok: false as const,
						code: "substrate_unavailable" as const,
						message: "no relaunch",
					}),
					verify: async () => "gone" as const,
					resolveLifecycleOwner: resolveFakeLifecycleOwner,
					close: async () => ({ ok: true }),
				},
				spawnPromptLayer: {
					awaitRegistration: async () => ({ ok: false as const }),
					dispatch: async () => ({ kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 }),
					reconcile: async () => ({ status: "unknown" as const }),
				},
			});
		return { agentDir, repoRoot, git, branchName: name, worktreePath, brokerKey, plan, makeBroker };
	}

	it("retains pre-seeded .gjc data and keeps the prepared claim unresolved on recovery", async () => {
		const f = await preparedWorktreeCase("task-preseeded", { preseeded: true });
		ensureLaunchWorktree(f.plan);
		const stash = preWorktreeGjcStashPath(f.worktreePath);
		expect(await fs.stat(stash)).toBeTruthy();
		expect(await Bun.file(path.join(f.worktreePath, ".gjc", "config.json")).text()).toBe('{"session":"demo"}\n');
		const broker = f.makeBroker();
		await broker.start();
		try {
			const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
			await recovered.open();
			expect(recovered.claim("task-preseeded")?.state).toBe("prepared");
			expect(await fs.stat(f.worktreePath)).toBeTruthy();
			expect(await Bun.file(path.join(f.worktreePath, ".gjc", "config.json")).text()).toBe('{"session":"demo"}\n');
			expect(await fs.stat(stash)).toBeTruthy();
		} finally {
			await broker.stop();
		}
	});

	it("restores the claim-owned pre-seeded .gjc stash on retry before releasing it", async () => {
		const f = await preparedWorktreeCase("task-retry-preseeded", { preseeded: true });
		const stash = preWorktreeGjcStashPath(f.worktreePath);
		const evacuation = evacuatePreWorktreeTarget(f.worktreePath);
		expect(evacuation.stashPath).toBe(stash);
		await Bun.write(
			path.join(path.dirname(f.worktreePath), `.gjc-owner-${path.basename(f.worktreePath)}`),
			f.plan.ownershipProof!,
		);
		expect(await fs.stat(f.worktreePath).catch(() => null)).toBeNull();
		expect(await Bun.file(path.join(stash, "config.json")).text()).toBe('{"session":"demo"}\n');

		const retried = ensureLaunchWorktree(f.plan);
		expect(retried.enabled && retried.created).toBe(true);
		expect(await fs.stat(f.worktreePath)).toBeTruthy();
		expect(await Bun.file(path.join(f.worktreePath, ".gjc", "config.json")).text()).toBe('{"session":"demo"}\n');
		expect(await fs.stat(stash)).toBeTruthy();
		releasePreparedWorktreeBackup(f.plan);
		expect(await fs.stat(stash).catch(() => null)).toBeNull();
	});

	it("keeps an unattributed stash untouched on retry and leaves the prepared claim unresolved", async () => {
		const f = await preparedWorktreeCase("task-unowned-stash", { preseeded: true });
		const stash = preWorktreeGjcStashPath(f.worktreePath);
		evacuatePreWorktreeTarget(f.worktreePath);
		expect(await Bun.file(path.join(stash, "config.json")).text()).toBe('{"session":"demo"}\n');
		expect(() => ensureLaunchWorktree(f.plan)).toThrow(/stash path already occupied/);
		expect(await fs.stat(f.worktreePath).catch(() => null)).toBeNull();
		expect(await Bun.file(path.join(stash, "config.json")).text()).toBe('{"session":"demo"}\n');
		const broker = f.makeBroker();
		await broker.start();
		try {
			const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
			await recovered.open();
			expect(recovered.claim("task-unowned-stash")?.state).toBe("prepared");
			expect(await Bun.file(path.join(stash, "config.json")).text()).toBe('{"session":"demo"}\n');
		} finally {
			await broker.stop();
		}
	});

	it("preserves the pre-seeded .gjc backup when recovery finds a foreign branch", async () => {
		const f = await preparedWorktreeCase("task-foreign-branch", { preseeded: true });
		ensureLaunchWorktree(f.plan);
		const stash = preWorktreeGjcStashPath(f.worktreePath);
		const stashedConfig = path.join(stash, "config.json");
		expect(await Bun.file(stashedConfig).text()).toBe('{"session":"demo"}\n');
		// Model an interruption before the stash was restored into the worktree, then a
		// user branch change while the Broker was stopped. The stash is the only copy.
		await fs.rm(path.join(f.worktreePath, ".gjc"), { recursive: true, force: true });
		f.git("-C", f.worktreePath, "checkout", "-q", "-b", "user-foreign-branch");
		const broker = f.makeBroker();
		await broker.start();
		try {
			const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
			await recovered.open();
			expect(recovered.claim("task-foreign-branch")?.state).toBe("prepared");
			expect(await Bun.file(stashedConfig).text()).toBe('{"session":"demo"}\n');
			expect(f.git("-C", f.worktreePath, "branch", "--show-current")).toBe("user-foreign-branch");
		} finally {
			await broker.stop();
		}
	});

	it("retains interrupted worktrees with user edits or commits and keeps claims unresolved", async () => {
		const edited = await preparedWorktreeCase("task-edited");
		ensureLaunchWorktree(edited.plan);
		await Bun.write(path.join(edited.worktreePath, "README.md"), "edited while broker stopped\n");
		const committed = await preparedWorktreeCase("task-committed");
		ensureLaunchWorktree(committed.plan);
		await Bun.write(path.join(committed.worktreePath, "README.md"), "committed while broker stopped\n");
		committed.git("-C", committed.worktreePath, "add", "README.md");
		committed.git("-C", committed.worktreePath, "commit", "-q", "-m", "user work");
		for (const f of [edited, committed]) {
			const broker = f.makeBroker();
			await broker.start();
			try {
				const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
				await recovered.open();
				expect(recovered.claim(f.branchName)?.state).toBe("prepared");
				expect(await fs.stat(f.worktreePath)).toBeTruthy();
			} finally {
				await broker.stop();
			}
		}
		expect(await Bun.file(path.join(edited.worktreePath, "README.md")).text()).toBe("edited while broker stopped\n");
		expect(committed.git("-C", committed.worktreePath, "log", "-1", "--pretty=%s")).toBe("user work");
	});

	it.skipIf(process.platform === "win32")(
		"suppresses repository hooks while recovering a prepared worktree",
		async () => {
			const f = await preparedWorktreeCase("task-hooks");
			ensureLaunchWorktree(f.plan);
			const marker = path.join(f.repoRoot, "reference-hook-ran");
			const hook = path.join(f.repoRoot, ".git", "hooks", "reference-transaction");
			await fs.mkdir(path.dirname(hook), { recursive: true });
			await Bun.write(hook, `#!/bin/sh\necho ran >> "${marker}"\n`);
			await fs.chmod(hook, 0o755);
			const broker = f.makeBroker();
			await broker.start();
			try {
				const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
				await recovered.open();
				expect(recovered.claim("task-hooks")?.state).toBe("closed");
				expect(await fs.stat(f.worktreePath).catch(() => null)).toBeNull();
				expect(await fs.stat(marker).catch(() => null)).toBeNull();
			} finally {
				await broker.stop();
			}
		},
	);

	it("recovers a clean prepared worktree before the admin ownership marker is written", async () => {
		const f = await preparedWorktreeCase("task-pre-marker");
		ensureLaunchWorktree(f.plan);
		const gitdirLine = (await Bun.file(path.join(f.worktreePath, ".git")).text())
			.split(/\r?\n/)
			.find(line => line.startsWith("gitdir:"));
		if (!gitdirLine) throw new Error("missing worktree gitdir");
		const adminDir = path.resolve(f.worktreePath, gitdirLine.slice("gitdir:".length).trim());
		await fs.rm(path.join(adminDir, "gjc-claim-ownership"));
		const sidecar = path.join(path.dirname(f.worktreePath), `.gjc-owner-${path.basename(f.worktreePath)}`);
		expect(await fs.stat(sidecar)).toBeTruthy();
		const broker = f.makeBroker();
		await broker.start();
		try {
			const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
			await recovered.open();
			expect(recovered.claim("task-pre-marker")?.state).toBe("closed");
			expect(await fs.stat(f.worktreePath).catch(() => null)).toBeNull();
			expect(await fs.stat(sidecar).catch(() => null)).toBeNull();
		} finally {
			await broker.stop();
		}
	});

	it.skipIf(process.platform === "win32")(
		"keeps a prepared claim unresolved until its ownership sidecar is released",
		async () => {
			const f = await preparedWorktreeCase("task-sidecar-release");
			ensureLaunchWorktree(f.plan);
			const sidecar = path.join(path.dirname(f.worktreePath), `.gjc-owner-${path.basename(f.worktreePath)}`);
			expect(await fs.stat(sidecar)).toBeTruthy();
			f.git("worktree", "remove", "--force", f.worktreePath);
			const bucket = path.dirname(f.worktreePath);
			await fs.chmod(bucket, 0o555);
			try {
				const broker = f.makeBroker();
				await broker.start();
				try {
					const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
					await recovered.open();
					expect(recovered.claim("task-sidecar-release")?.state).toBe("prepared");
					expect(await fs.stat(sidecar)).toBeTruthy();
				} finally {
					await broker.stop();
				}
			} finally {
				await fs.chmod(bucket, 0o755);
			}
			const retried = f.makeBroker();
			await retried.start();
			try {
				const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
				await recovered.open();
				expect(recovered.claim("task-sidecar-release")?.state).toBe("closed");
				expect(await fs.stat(sidecar).catch(() => null)).toBeNull();
			} finally {
				await retried.stop();
			}
		},
	);

	it("keeps a prepared claim unresolved while locked and reclaims a dead-owner target lock", async () => {
		const f = await preparedWorktreeCase("task-locked");
		ensureLaunchWorktree(f.plan);
		const release = acquireTargetLock(f.worktreePath);
		try {
			const broker = f.makeBroker();
			await broker.start();
			try {
				const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
				await recovered.open();
				expect(recovered.claim("task-locked")?.state).toBe("prepared");
				expect(await fs.stat(f.worktreePath)).toBeTruthy();
			} finally {
				await broker.stop();
			}
		} finally {
			release();
		}
		const lockPath = path.join(path.dirname(f.worktreePath), `.gjc-lock-${path.basename(f.worktreePath)}`);
		await Bun.write(
			lockPath,
			JSON.stringify({
				version: 1,
				worktreePath: path.resolve(f.worktreePath),
				pid: 2_147_483_647,
				processIncarnation: null,
				timestamp: Date.now(),
				lockId: "dead-owner-lock",
			}),
		);
		const broker = f.makeBroker();
		await broker.start();
		try {
			const recovered = new SpawnAuthorityStore(f.agentDir, f.brokerKey);
			await recovered.open();
			expect(recovered.claim("task-locked")?.state).toBe("closed");
			expect(await fs.stat(f.worktreePath).catch(() => null)).toBeNull();
			expect(await fs.stat(lockPath).catch(() => null)).toBeNull();
		} finally {
			await broker.stop();
		}
	});

	it("closes a legacy Darwin proof-only headless child during startup recovery", async () => {
		const agentDir = await temp();
		const cwd = await temp();
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		const childSessionId = "legacy-darwin-child";
		try {
			const incarnation = processIncarnation(child.pid);
			if (!incarnation) throw new Error("child incarnation unavailable");
			const providerIdentity = "legacy-darwin-provider";
			const stateFile = path.join(
				sessionRuntimeDir(cwd, childSessionId),
				"spawn-substrates",
				`${providerIdentity}.json`,
			);
			await fs.mkdir(path.dirname(stateFile), { recursive: true });
			await fs.writeFile(
				stateFile,
				`${JSON.stringify({
					version: 1,
					pid: child.pid,
					processIncarnation: incarnation,
					providerIdentity,
					childSessionId,
					createdAt: Date.now(),
				})}\n`,
			);
			const proof: SpawnSubstrateProof = {
				substrateKind: "headless",
				providerIdentity,
				pid: child.pid,
				processIncarnation: incarnation,
				stateFileProof: { stateFile, childSessionId },
			};
			const owner = await store.claimOrJoin("legacy-darwin-proof-only", bindingMac, bindingMac, "root-session");
			if (owner.kind !== "owner") throw new Error("expected owner");
			await store.persistTransition("legacy-darwin-proof-only", {
				claimId: owner.claim.claimId,
				from: "prepared",
				to: "substrate_starting",
				childId: childSessionId,
				launchCwd: cwd,
			});
			await store.persistTransition("legacy-darwin-proof-only", {
				claimId: owner.claim.claimId,
				from: "substrate_starting",
				to: "substrate_starting",
				childId: childSessionId,
				substrateProof: proof,
			});
			await store.releaseOwner("legacy-darwin-proof-only");
			const broker = new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: createSpawnSubstrateProvider({
					platform: "darwin",
					selectMultiplexer: () => "none",
					launchStateRoot: agentDir,
				}),
			});
			await broker.start();
			try {
				await Promise.race([
					child.exited,
					Bun.sleep(5_000).then(() => {
						throw new Error("legacy Darwin headless child was not closed during startup recovery");
					}),
				]);
				const recovered = new SpawnAuthorityStore(agentDir, brokerKey);
				await recovered.open();
				expect(recovered.claim("legacy-darwin-proof-only")?.state).toBe("closed");
				expect(recovered.authority("legacy-darwin-proof-only")).toBeUndefined();
			} finally {
				await broker.stop();
			}
		} finally {
			if (child.exitCode === null) child.kill(9);
			await child.exited.catch(() => undefined);
		}
	});
});

describe("Broker spawn close and orphan reaper", () => {
	const verifier = { verifyMasterCapability: async () => ({ allowed: true }) };
	const spawnInput = () => ({
		task: "close-task",
		masterCapability: "close-capability",
		ownerSessionId: "master-close",
		attestationEpoch: "epoch-close",
		cwd: process.cwd(),
	});
	type ProviderProbe = { verdict: "verified" | "mismatch" | "gone"; closes: number; closePending?: boolean };
	function provider(probe: ProviderProbe) {
		return {
			launch: async () => ({
				ok: true as const,
				proof: {
					substrateKind: "headless" as const,
					providerIdentity: "close-provider",
					pid: 995,
					processIncarnation: "inc-995",
				},
			}),
			verify: async () => probe.verdict,
			resolveLifecycleOwner: resolveFakeLifecycleOwner,
			close: async () => {
				probe.closes += 1;
				if (probe.closePending) return { ok: false, code: "substrate_close_pending" };
				probe.verdict = "gone";
				return { ok: true };
			},
		};
	}
	const promptLayer = {
		awaitRegistration: async (input: SpawnRegistrationRequest) => ({
			ok: true as const,
			registration: {
				sessionId: input.childId,
				lifecycleRequestId: input.effectMarker,
				endpointGeneration: 1,
				pid: input.owner.pid,
				processIncarnation: input.owner.incarnation,
				cwd: input.cwd,
				stateRoot: input.stateRoot,
			},
		}),
		dispatch: async () => ({
			kind: "accepted" as const,
			commandId: "cmd-close",
			turnId: "turn-close",
			acceptedAt: 5,
		}),
		reconcile: async () => ({ status: "unknown" as const }),
	};

	async function acceptedChild(broker: Broker, key: string): Promise<string> {
		const response = (await broker.handleRequest("session.spawn", spawnInput(), key)) as {
			ok: boolean;
			result?: { sessionId?: string };
		};
		expect(response.ok).toBe(true);
		const childId = response.result?.sessionId;
		if (!childId) throw new Error("spawn success did not return a child id");
		return childId;
	}

	it("replays an accepted durable spawn claim when substrate availability later fails", async () => {
		const agentDir = await temp();
		let available = true;
		let launches = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				availability: () =>
					available
						? { ok: true as const }
						: {
								ok: false as const,
								code: "substrate_unavailable" as const,
								message: "substrate became unavailable",
							},
				launch: async () => {
					launches += 1;
					return {
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "availability-provider",
							pid: 4242,
							processIncarnation: "inc-4242",
						},
					};
				},
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: spawnPromptLayerFake,
		});
		await broker.start();
		try {
			const accepted = await broker.handleRequest("session.spawn", spawnInput(), "availability-replay-key");
			expect(accepted).toMatchObject({ ok: true, result: { code: "spawn_accepted" } });
			available = false;
			const replay = await broker.handleRequest("session.spawn", spawnInput(), "availability-replay-key");
			expect(replay).toMatchObject({ ok: true, result: { code: "spawn_replayed" } });
			const fresh = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), task: "fresh-task" },
				"availability-new-key",
			);
			expect(fresh).toMatchObject({ ok: false, error: { code: "substrate_unavailable" } });
			expect(launches).toBe(1);
		} finally {
			await broker.stop();
		}
	});

	it("refuses ordinary spawn on Darwin without tmux before writing a durable claim", async () => {
		const agentDir = await temp();
		let launches = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: createSpawnSubstrateProvider({
				platform: "darwin",
				selectMultiplexer: () => "none",
				startHeadless: () => {
					launches++;
					return { pid: 996, terminate() {} };
				},
			}),
			spawnPromptLayer: promptLayer,
		});
		await broker.start();
		try {
			const response = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), cwd: agentDir },
				"darwin-no-tmux-key",
			);
			expect(response).toMatchObject({
				ok: false,
				error: { code: "substrate_unavailable", message: expect.stringContaining("require tmux") },
			});
			expect(launches).toBe(0);
			const store = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
			await store.open();
			expect(store.claims()).toEqual([]);
		} finally {
			await broker.stop();
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("launches after dropping unsupported broker-inherited environment entries", async () => {
		const agentDir = await temp();
		let launchEnvironment: NodeJS.ProcessEnv | undefined;
		const drops: string[][] = [];
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: createSpawnSubstrateProvider({
				platform: "linux",
				selectMultiplexer: () => "none",
				startHeadless: (_spec, environment) => {
					launchEnvironment = environment;
					return { pid: 996, terminate() {} };
				},
				processIncarnation: pid => (pid === 996 ? "inc-996" : undefined),
				openLifecycleProcess: pid =>
					pid === 996
						? {
								pid,
								incarnation: "inc-996",
								ppid: process.pid,
								status: () => "running",
								children: () => [],
							}
						: null,
				isProcessGone: () => false,
				onInheritedEnvironmentDrop: names => drops.push([...names]),
			}),
			spawnPromptLayer: promptLayer,
		});
		setLifecycleCommandResolverForTest(broker, () => ({
			kind: "compiled",
			file: "child-command",
			args: [],
			env: { "FOO-BAR": "retained-by-os", TOO_LARGE: "x".repeat(4097), SAFE_PARENT: "kept" },
		}));
		await broker.start();
		try {
			const response = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), cwd: agentDir },
				"inherited-environment-key",
			);
			expect(response).toMatchObject({ ok: true, result: { code: "spawn_accepted" } });
			expect(launchEnvironment).toMatchObject({ SAFE_PARENT: "kept" });
			expect(launchEnvironment?.["FOO-BAR"]).toBeUndefined();
			expect(launchEnvironment?.TOO_LARGE).toBeUndefined();
			expect(drops).toEqual([["FOO-BAR", "TOO_LARGE"]]);
		} finally {
			setLifecycleCommandResolverForTest(broker, undefined);
			await broker.stop();
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("closes only a re-proven substrate and replays repeated close safely", async () => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: provider(probe),
			spawnPromptLayer: promptLayer,
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, "close-key");
			const closed = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			expect(closed).toMatchObject({ ok: true, result: { code: "spawn_child_closed", sessionId: childId } });
			expect(probe.closes).toBe(1);
			const again = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			expect(again).toMatchObject({ ok: true, result: { code: "spawn_child_closed" } });
			expect(probe.closes).toBe(1);
			const store = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
			await store.open();
			const claim = store.claims().find(candidate => candidate.childId === childId);
			expect(claim?.state).toBe("closed");
			expect(store.authority(claim?.lifecycleIdentity ?? "")?.closeState).toBe("closed");
		} finally {
			await broker.stop();
		}
	});

	it("retains close_requested until the exact headless incarnation is observed gone", async () => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0, closePending: true };
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: provider(probe),
			spawnPromptLayer: promptLayer,
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, "close-pending-key");
			const retained = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			expect(retained).toMatchObject({ ok: false, error: { code: "close_refused" } });
			expect(probe.closes).toBe(1);
			const store = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
			await store.open();
			const claim = store.claims().find(candidate => candidate.childId === childId);
			const identity = claim?.lifecycleIdentity ?? "";
			expect(claim?.state).toBe("accepted");
			expect(store.authority(identity)).toMatchObject({ closeState: "close_requested" });

			// A later maintenance pass retries the close request. The provider reports
			// success only after it observes the exact incarnation gone.
			probe.closePending = false;
			await broker.reapSpawnOrphansOnce();
			expect(probe.closes).toBe(2);
			const reopened = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
			await reopened.open();
			expect(reopened.claim(identity)?.state).toBe("closed");
			expect(reopened.authority(identity)?.closeState).toBe("closed");
		} finally {
			await broker.stop();
		}
	});

	it("closes the launched substrate on every post-launch failure exit", async () => {
		// The registration-failure BRANCH is not the only post-launch exit: a throw
		// from awaitRegistration, verify, or a durable transition all leak the same
		// substrate, and none of them persists an authority row for the reaper.
		const exits = [
			{ name: "awaitRegistration throws", registration: "throw" as const },
			{ name: "awaitRegistration returns false", registration: "false" as const },
		];
		for (const exit of exits) {
			const agentDir = await temp();
			let closes = 0;
			const broker = new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: {
					launch: async () => ({
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "leak-p",
							pid: 981,
							processIncarnation: "inc-981",
						},
					}),
					verify: async () => "verified" as const,
					resolveLifecycleOwner: resolveFakeLifecycleOwner,
					close: async () => {
						closes += 1;
						return { ok: true };
					},
				},
				spawnPromptLayer: {
					awaitRegistration: async () => {
						if (exit.registration === "throw") throw new Error("registration transport failed");
						return { ok: false as const };
					},
					dispatch: async () => ({ kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 }),
					reconcile: async () => ({ status: "unknown" as const }),
				},
			});
			await broker.start();
			try {
				const response = await broker.handleRequest("session.spawn", spawnInput(), `exit-${exit.registration}`);
				expect(response, exit.name).toMatchObject({ ok: false, error: { code: "spawn_failed" } });
				expect(closes, exit.name).toBe(1);
			} finally {
				await broker.stop();
			}
		}
	});

	it("retains uncertainty when a recovery verify throws instead of answering", async () => {
		const agentDir = await temp();
		const brokerKey = await getBrokerIdentityKey(agentDir);
		const store = new SpawnAuthorityStore(agentDir, brokerKey);
		await store.open();
		const mac = "e".repeat(64);
		const owner = await store.claimOrJoin("recover-throw", mac);
		if (owner.kind !== "owner") throw new Error("expected owner");
		await store.persistTransition("recover-throw", {
			claimId: owner.claim.claimId,
			from: "prepared",
			to: "substrate_starting",
			childId: "child-throw",
		});
		const at = Date.now();
		await store.persistTransition("recover-throw", {
			claimId: owner.claim.claimId,
			from: "substrate_starting",
			to: "authority_active",
			childId: "child-throw",
			authority: {
				version: 1,
				authorityId: "authority-throw",
				claimId: owner.claim.claimId,
				childId: "child-throw",
				ownerSessionId: "master-flow",
				lifecycleIdentity: "recover-throw",
				substrateKind: "headless",
				providerIdentity: "p",
				pid: 982,
				processIncarnation: "inc-982",
				endpointGeneration: 1,
				endpointPid: 982,
				endpointIncarnation: "inc-982",
				endpointCwd: "/pinned/workspace-982",
				endpointStateRoot: "/pinned/workspace-982/.gjc/state",
				closeState: "active",
				createdAt: at,
				updatedAt: at,
			},
		});
		await store.releaseOwner("recover-throw");
		let verifyCalls = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: false as const,
					code: "substrate_unavailable" as const,
					message: "no relaunch",
				}),
				verify: async () => {
					verifyCalls += 1;
					throw new Error("verify transport failed");
				},
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => ({ kind: "accepted" as const, commandId: "c", turnId: "t", acceptedAt: 1 }),
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			// A thrown verify is not evidence of a healthy substrate.
			const reopened = new SpawnAuthorityStore(agentDir, brokerKey);
			await reopened.open();
			expect(reopened.claim("recover-throw")?.state).toBe("uncertain");
			expect(verifyCalls).toBeGreaterThanOrEqual(1);
		} finally {
			await broker.stop();
		}
	});

	it("rejects an unknown model profile before any substrate effect", async () => {
		const agentDir = await temp();
		let launches = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => {
					launches += 1;
					return {
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "p",
							pid: 991,
							processIncarnation: "inc-991",
						},
					};
				},
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: promptLayer,
		});
		await broker.start();
		try {
			const response = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), modelPreset: "definitely-not-a-profile" },
				"bad-profile-key",
			);
			expect(response).toMatchObject({ ok: false });
			// The failure must be typed and pre-effect, not uncertainty after launch.
			expect((response as { error: { code: string } }).error.code).not.toBe("terminal_uncertain");
			expect(launches).toBe(0);
			// No durable claim is committed either: the rejection precedes claimOrJoin.
			const journal = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
			await journal.open();
			expect(journal.claims()).toHaveLength(0);
		} finally {
			await broker.stop();
		}
	});

	it("rejects an unknown model id before any claim, ledger, substrate, or seed effect", async () => {
		const agentDir = await temp();
		await writeSpawnModelFixtures(agentDir);
		let launches = 0;
		let dispatches = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => {
					launches += 1;
					return {
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "unknown-model-provider",
							pid: 990,
							processIncarnation: "inc-990",
						},
					};
				},
				verify: async () => "verified" as const,
				resolveLifecycleOwner: async () => ({ ok: true as const, owner: { pid: 990, incarnation: "inc-990" } }),
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async () => ({ ok: false as const }),
				dispatch: async () => {
					dispatches += 1;
					return { kind: "accepted" as const, commandId: "unused", turnId: "unused", acceptedAt: 1 };
				},
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const invalid = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), modelId: "   " },
				"invalid-model-key",
			);
			expect(invalid).toMatchObject({ ok: false, error: { code: "invalid_input" } });
			const response = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), modelId: "fixture/missing-model" },
				"bad-model-key",
			);
			expect(response).toMatchObject({ ok: false, error: { code: "unknown_model" } });
			expect(launches).toBe(0);
			expect(dispatches).toBe(0);
			const authorityJournal = Bun.file(path.join(agentDir, "sdk", "spawn-authority.jsonl"));
			expect((await authorityJournal.exists()) ? (await authorityJournal.text()).trim() : "").toBe("");
			const lifecycleLedger = Bun.file(path.join(agentDir, "sdk", "lifecycle-ledger.jsonl"));
			expect((await lifecycleLedger.exists()) ? (await lifecycleLedger.text()).trim() : "").toBe("");
		} finally {
			await broker.stop();
		}
	});

	it("canonicalizes an accepted model id before launch and preserves canonical replay identity", async () => {
		const agentDir = await temp();
		await writeSpawnModelFixtures(agentDir);
		let launches = 0;
		let launchModelId: string | undefined;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async spec => {
					launches += 1;
					const request = JSON.parse(spec.env?.GJC_SDK_LIFECYCLE_REQUEST ?? "{}") as { modelId?: string };
					launchModelId = request.modelId;
					return {
						ok: true as const,
						proof: {
							substrateKind: "headless" as const,
							providerIdentity: "canonical-model-provider",
							pid: 989,
							processIncarnation: "inc-989",
						},
					};
				},
				verify: async () => "verified" as const,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => ({ ok: true }),
			},
			spawnPromptLayer: {
				awaitRegistration: async (input: SpawnRegistrationRequest) => ({
					ok: true as const,
					registration: {
						sessionId: input.childId,
						lifecycleRequestId: input.effectMarker,
						endpointGeneration: 1,
						pid: 989,
						processIncarnation: "inc-989",
						cwd: input.cwd,
						stateRoot: input.stateRoot,
					},
				}),
				dispatch: async () => ({
					kind: "accepted" as const,
					commandId: "cmd-canonical",
					turnId: "turn-canonical",
					acceptedAt: 1,
				}),
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const first = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), modelId: "shared" },
				"canonical-model-key",
			);
			expect(first).toMatchObject({ ok: true, result: { code: "spawn_accepted" } });
			expect(launches).toBe(1);
			expect(launchModelId).toBe("fixture-b/shared");
			await fs.rm(path.join(agentDir, "models.yml"));
			const replay = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), modelId: "shared" },
				"canonical-model-key",
			);
			expect(replay).toMatchObject({ ok: true, result: { code: "spawn_replayed" } });
			expect(launches).toBe(1);
			const conflict = await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), modelId: "fixture-b/shared" },
				"canonical-model-key",
			);
			expect(conflict).toMatchObject({ ok: false, error: { code: "idempotency_conflict" } });
		} finally {
			await broker.stop();
		}
	});

	it.each([
		["win32", true],
		["darwin", false],
	] as const)("%s Broker spawn persists its authority claim when the journal directory cannot be flushed: launches=%p", async (platform, launches) => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const base = provider(probe);
		let launched = 0;
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				...base,
				launch: async () => {
					launched += 1;
					return await base.launch();
				},
			},
			spawnPromptLayer: promptLayer,
		});
		await broker.start();
		const journalDirectory = path.join(agentDir, "sdk");
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const realOpen = fs.open;
		// Windows refuses a read-only handle on a directory; every other open is real.
		const open = spyOn(fs, "open").mockImplementation((async (
			file: Parameters<typeof fs.open>[0],
			...rest: unknown[]
		) => {
			if (path.resolve(String(file)) === journalDirectory)
				throw Object.assign(new Error(`EPERM: operation not permitted, open '${journalDirectory}'`), {
					code: "EPERM",
				});
			return await (realOpen as (...args: unknown[]) => ReturnType<typeof fs.open>)(file, ...rest);
		}) as typeof fs.open);
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: platform });
			const response = (await broker.handleRequest("session.spawn", spawnInput(), `journal-${platform}`)) as {
				ok: boolean;
			};
			Object.defineProperty(process, "platform", platformDescriptor!);
			expect(response.ok).toBe(launches);
			expect(launched).toBe(launches ? 1 : 0);
			if (launches) {
				// The claim is durable: a fresh store reopening the journal sees it.
				const reopened = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
				await reopened.open();
				expect(reopened.claims()).toHaveLength(1);
			}
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
			open.mockRestore();
			await broker.stop();
		}
	});

	it("pins child registration to the launch locator and the dispatch endpoint", async () => {
		const agentDir = await temp();
		const seen: { pinned?: { endpointGeneration: number; pid: number } } = {};
		const registrations: { childId: string; cwd: string; stateRoot: string }[] = [];
		const closedProofs: SpawnSubstrateProof[] = [];
		const substrate = provider({ verdict: "verified", closes: 0 });
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				...substrate,
				resolveLifecycleOwner: async () => ({ ok: true, owner: { pid: 4242, incarnation: "inc-4242" } }),
				close: async proof => {
					closedProofs.push(proof);
					return substrate.close();
				},
			},
			spawnPromptLayer: {
				awaitRegistration: async (input: SpawnRegistrationRequest) => {
					// The launch locator must reach the matcher; a same-id row from an
					// unrelated workspace must not satisfy this spawn.
					registrations.push(input);
					return {
						ok: true as const,
						registration: {
							sessionId: input.childId,
							lifecycleRequestId: input.effectMarker,
							endpointGeneration: 7,
							pid: 4242,
							processIncarnation: "inc-4242",
							cwd: input.cwd,
							stateRoot: input.stateRoot,
						},
					};
				},
				dispatch: async input => {
					seen.pinned = input.pinned;
					return { kind: "accepted" as const, commandId: "cmd-pin", turnId: "turn-pin", acceptedAt: 3 };
				},
				reconcile: async () => ({ status: "unknown" as const }),
			},
		});
		await broker.start();
		try {
			const response = (await broker.handleRequest("session.spawn", spawnInput(), "pin-key")) as { ok: boolean };
			expect(response.ok).toBe(true);
			expect(registrations).toHaveLength(1);
			expect(path.isAbsolute(registrations[0]!.cwd)).toBe(true);
			expect(registrations[0]!.stateRoot.length).toBeGreaterThan(0);
			// The proven endpoint identity is carried into the seed dispatch.
			expect(seen.pinned).toMatchObject({ endpointGeneration: 7, pid: 4242 });
			const store = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
			await store.open();
			const claim = store.claims()[0];
			expect(store.authority(claim?.lifecycleIdentity ?? "")).toMatchObject({
				pid: 995,
				processIncarnation: "inc-995",
				endpointPid: 4242,
				endpointIncarnation: "inc-4242",
			});
			const closed = await broker.handleRequest("session.close", { sessionId: claim?.childId }, undefined);
			expect(closed).toMatchObject({ ok: true, result: { code: "spawn_child_closed" } });
			expect(closedProofs).toEqual([
				{
					substrateKind: "headless",
					providerIdentity: "close-provider",
					pid: 995,
					processIncarnation: "inc-995",
				},
			]);
		} finally {
			await broker.stop();
		}
	});

	it("routes the session id alias through exact spawn close", async () => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: provider(probe),
			spawnPromptLayer: promptLayer,
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, "alias-key");
			// `id` is a supported alias normalized later by the generic path; if the
			// spawn fast path misses it, generic close can signal the child PID
			// without the provider's exact substrate proof.
			const closed = await broker.handleRequest("session.close", { id: childId }, undefined);
			expect(closed).toMatchObject({ ok: true, result: { code: "spawn_child_closed", sessionId: childId } });
			expect(probe.closes).toBe(1);
			const store = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
			await store.open();
			expect(store.claims().find(row => row.childId === childId)?.state).toBe("closed");
		} finally {
			await broker.stop();
		}
	});

	const hostCloseLayer = (
		probe: ProviderProbe,
		outcome: "accepted-exits" | "accepted-stays" | "accepted-mismatch" | "unavailable" | "throws",
		calls: { pid: number; endpointGeneration: number; substrateClosesBefore: number }[],
	) => ({
		...promptLayer,
		close: async (input: { sessionId: string; pinned: { pid: number; endpointGeneration: number } }) => {
			calls.push({
				pid: input.pinned.pid,
				endpointGeneration: input.pinned.endpointGeneration,
				substrateClosesBefore: probe.closes,
			});
			if (outcome === "throws") throw new Error("endpoint exploded");
			if (outcome === "accepted-exits") probe.verdict = "gone";
			// A reused pid after the acknowledgement is not proof that this host exited.
			if (outcome === "accepted-mismatch") probe.verdict = "mismatch";
			return outcome === "unavailable" ? ("unavailable" as const) : ("accepted" as const);
		},
	});

	it("closes a headless host through its own endpoint before any substrate signal", async () => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const calls: { pid: number; endpointGeneration: number; substrateClosesBefore: number }[] = [];
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: provider(probe),
			spawnPromptLayer: hostCloseLayer(probe, "accepted-exits", calls),
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, "graceful-key");
			const closed = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			expect(closed).toMatchObject({ ok: true, result: { code: "spawn_child_closed", sessionId: childId } });
			// Only the registration-pinned endpoint is asked, and no substrate signal follows.
			expect(calls).toEqual([{ pid: 995, endpointGeneration: 1, substrateClosesBefore: 0 }]);
			expect(probe.closes).toBe(0);
			const store = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
			await store.open();
			const claim = store.claims().find(row => row.childId === childId);
			expect(claim?.state).toBe("closed");
			expect(store.authority(claim?.lifecycleIdentity ?? "")?.closeState).toBe("closed");
		} finally {
			await broker.stop();
		}
	});

	it.each([
		"accepted-stays",
		"unavailable",
		"throws",
	] as const)("escalates through the exact substrate close when the host close is %s", async outcome => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const calls: { pid: number; endpointGeneration: number; substrateClosesBefore: number }[] = [];
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: provider(probe),
			spawnPromptLayer: hostCloseLayer(probe, outcome, calls),
			spawnHostCloseGraceMs: 150,
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, `escalate-${outcome}`);
			const started = Date.now();
			const closed = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			expect(closed).toMatchObject({ ok: true, result: { code: "spawn_child_closed", sessionId: childId } });
			expect(calls).toEqual([{ pid: 995, endpointGeneration: 1, substrateClosesBefore: 0 }]);
			expect(probe.closes).toBe(1);
			// Only an acknowledged close earns the exit grace before escalation.
			if (outcome === "accepted-stays") expect(Date.now() - started).toBeGreaterThanOrEqual(150);
		} finally {
			await broker.stop();
		}
	});

	it("retains a host whose identity stops re-proving after it acknowledged close, without any signal", async () => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const calls: { pid: number; endpointGeneration: number; substrateClosesBefore: number }[] = [];
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: provider(probe),
			spawnPromptLayer: hostCloseLayer(probe, "accepted-mismatch", calls),
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, "accepted-mismatch-key");
			const closed = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			expect(closed).toMatchObject({ ok: false, error: { code: "close_refused" } });
			expect(calls).toHaveLength(1);
			// A reused pid is not this host: it is neither proven gone nor signaled.
			expect(probe.closes).toBe(0);
		} finally {
			await broker.stop();
		}
	});

	type HeadlessHost = { alive: boolean; signals: string[]; dieAfterReads?: number };
	function exactHeadlessProvider(host: HeadlessHost) {
		const exact = createSpawnSubstrateProvider({
			platform: "linux",
			selectMultiplexer: () => "none",
			startHeadless: () => ({ pid: 996, terminate() {} }),
			processIncarnation: pid => {
				if (pid !== 996) return undefined;
				if (host.dieAfterReads !== undefined && --host.dieAfterReads < 0) host.alive = false;
				return host.alive ? "inc-996" : undefined;
			},
			isProcessGone: pid => pid === 996 && !host.alive,
			signalHeadless: (_pid, _incarnation, _platform, signal) => {
				host.signals.push(signal);
				host.alive = false;
				return true;
			},
			sleep: async () => {},
		});
		// Registration binding is covered by the substrate suite; resolving the owner
		// here would consume the scripted incarnation reads these close tests count.
		return { ...exact, resolveLifecycleOwner: resolveFakeLifecycleOwner };
	}
	async function closeExactHeadless(
		key: string,
		host: HeadlessHost,
		close: (host: HeadlessHost) => Promise<"accepted" | "unavailable">,
		graceMs = 5_000,
	): Promise<{ first: unknown; second?: unknown }> {
		const agentDir = await temp();
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: exactHeadlessProvider(host),
			spawnPromptLayer: { ...promptLayer, close: async () => await close(host) },
			spawnHostCloseGraceMs: graceMs,
		});
		setLifecycleCommandResolverForTest(broker, () => ({
			kind: "compiled",
			file: "child-command",
			args: [],
			env: {},
		}));
		await broker.start();
		try {
			const response = (await broker.handleRequest("session.spawn", { ...spawnInput(), cwd: agentDir }, key)) as {
				ok: boolean;
				result?: { sessionId?: string };
			};
			expect(response.ok).toBe(true);
			const childId = response.result!.sessionId!;
			const first = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			const second = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			return { first, second };
		} finally {
			setLifecycleCommandResolverForTest(broker, undefined);
			await broker.stop();
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	}

	it.each([
		"unavailable",
		"throws",
	] as const)("closes a host that exits although its close acknowledgement was %s, without any signal", async outcome => {
		const host: HeadlessHost = { alive: true, signals: [] };
		const { first, second } = await closeExactHeadless(`lost-ack-${outcome}`, host, async current => {
			// The host ran session.close, but the acknowledgement never arrived.
			current.alive = false;
			if (outcome === "throws") throw new Error("socket closed before the response");
			return "unavailable";
		});
		expect(first).toMatchObject({ ok: true, result: { code: "spawn_child_closed" } });
		expect(second).toMatchObject({ ok: true, result: { code: "spawn_child_closed" } });
		expect(host.signals).toEqual([]);
	});

	it("closes a host that exits right after the grace expired, without any signal", async () => {
		const host: HeadlessHost = { alive: true, signals: [] };
		const { first } = await closeExactHeadless(
			"grace-boundary",
			host,
			async current => {
				// Still alive for the grace check, gone when the escalation re-verifies.
				current.dieAfterReads = 1;
				return "accepted";
			},
			0,
		);
		expect(first).toMatchObject({ ok: true, result: { code: "spawn_child_closed" } });
		expect(host.signals).toEqual([]);
	});

	it("closes a host that already exited before close was requested, without any signal", async () => {
		const host: HeadlessHost = { alive: true, signals: [] };
		const closeCalls: string[] = [];
		const agentDir = await temp();
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: exactHeadlessProvider(host),
			spawnPromptLayer: {
				...promptLayer,
				close: async () => {
					closeCalls.push("close");
					return "accepted" as const;
				},
			},
		});
		setLifecycleCommandResolverForTest(broker, () => ({
			kind: "compiled",
			file: "child-command",
			args: [],
			env: {},
		}));
		await broker.start();
		try {
			const response = (await broker.handleRequest(
				"session.spawn",
				{ ...spawnInput(), cwd: agentDir },
				"already-gone-key",
			)) as { ok: boolean; result?: { sessionId?: string } };
			expect(response.ok).toBe(true);
			host.alive = false;
			const closed = await broker.handleRequest(
				"session.close",
				{ sessionId: response.result!.sessionId! },
				undefined,
			);
			expect(closed).toMatchObject({ ok: true, result: { code: "spawn_child_closed" } });
			expect(closeCalls).toEqual([]);
			expect(host.signals).toEqual([]);
		} finally {
			setLifecycleCommandResolverForTest(broker, undefined);
			await broker.stop();
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it.each([
		["forward", 3_600_000],
		["backward", -3_600_000],
	] as const)("measures the close grace on monotonic time when the wall clock steps %s", async (_direction, step) => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		let armed = false;
		let stepped = false;
		const exact = provider(probe);
		// The wall clock steps once the grace has started: at the first re-verification.
		const base = {
			...exact,
			verify: async () => {
				if (armed) stepped = true;
				return await exact.verify();
			},
		};
		const wallNow = Date.now.bind(Date);
		const clock = spyOn(Date, "now");
		clock.mockImplementation(() => wallNow() + (stepped ? step : 0));
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: base,
			spawnPromptLayer: {
				...promptLayer,
				close: async () => {
					armed = true;
					if (step > 0) setTimeout(() => (probe.verdict = "gone"), 200);
					return "accepted" as const;
				},
			},
			spawnHostCloseGraceMs: step > 0 ? 2_000 : 300,
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, `clock-${step}`);
			const started = performance.now();
			const closed = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			const elapsed = performance.now() - started;
			expect(closed).toMatchObject({ ok: true, result: { code: "spawn_child_closed" } });
			if (step > 0) {
				// A forward step must not cut the host's cleanup short.
				expect(probe.closes).toBe(0);
			} else {
				// A backward step must not stretch the grace beyond its bound.
				expect(probe.closes).toBe(1);
				expect(elapsed).toBeLessThan(2_000);
			}
		} finally {
			clock.mockRestore();
			await broker.stop();
		}
	});

	it.each([
		"gone after its failed close",
		"gone before close",
	] as const)("keeps a managed close that failed retained when its substrate is %s", async phase => {
		const agentDir = await temp();
		let verdict: "verified" | "gone" = "verified";
		const closes: string[] = [];
		const hostCloses: string[] = [];
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: {
				launch: async () => ({
					ok: true as const,
					proof: {
						substrateKind: "tmux" as const,
						providerIdentity: "managed-close-provider",
						nativeSessionId: "$7",
						pid: 995,
						processIncarnation: "inc-995",
						ownerGeneration: 3,
					},
				}),
				verify: async () => verdict,
				resolveLifecycleOwner: resolveFakeLifecycleOwner,
				close: async () => {
					// The cooperative close failed (no matching verdict), but the session went away.
					closes.push("close");
					verdict = "gone";
					return { ok: false, code: "substrate_close_failed" };
				},
			},
			spawnPromptLayer: {
				...promptLayer,
				close: async () => {
					hostCloses.push("close");
					return "accepted" as const;
				},
			},
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, `managed-failed-close-${phase}`);
			// Managed close keeps its pre-existing contract for an already-gone session too.
			if (phase === "gone before close") verdict = "gone";
			const closed = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			// Only the matching terminal verdict closes a managed owner; absence is not enough.
			expect(closed).toMatchObject({ ok: false, error: { code: "close_refused" } });
			expect(closes).toEqual(["close"]);
			// A managed owner is never asked to close through the host endpoint.
			expect(hostCloses).toEqual([]);
		} finally {
			await broker.stop();
		}
	});

	it.each([
		["the Broker lifecycle marker", "lifecycle-marker-close"],
		["no lifecycle marker", undefined],
	] as const)("sends the production host close over the pinned endpoint with %s", async (_label, marker) => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const hostIncarnation = processIncarnation(process.pid);
		const registrations: SpawnRegistrationRequest[] = [];
		const received: Record<string, unknown>[] = [];
		const token = "spawn-close-token";
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, instance) {
				if (new URL(request.url).searchParams.get("token") !== token)
					return new Response("Unauthorized", { status: 401 });
				if (instance.upgrade(request, { data: undefined })) return undefined;
				return new Response("WebSocket upgrade required", { status: 426 });
			},
			websocket: {
				open(socket) {
					socket.send(JSON.stringify({ type: "hello" }));
				},
				message(socket, message) {
					const frame = JSON.parse(String(message)) as Record<string, unknown>;
					received.push(frame);
					const input = frame.input as Record<string, unknown> | undefined;
					const authorized =
						frame.type === "control_request" &&
						frame.operation === "session.close" &&
						input?.[BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD] === marker;
					if (authorized) probe.verdict = "gone";
					socket.send(JSON.stringify({ type: "control_response", id: frame.id, ok: authorized }));
				},
			},
		});
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			// The resolved SDK host is this test process, which serves the pinned endpoint.
			spawnSubstrateProvider: {
				...provider(probe),
				resolveLifecycleOwner: async () => ({
					ok: true as const,
					owner: { pid: process.pid, incarnation: hostIncarnation ?? "missing-incarnation" },
				}),
			},
			spawnPromptLayer: {
				awaitRegistration: async (input: SpawnRegistrationRequest) => {
					registrations.push(input);
					return {
						ok: true as const,
						registration: {
							sessionId: input.childId,
							lifecycleRequestId: input.effectMarker,
							endpointGeneration: 1,
							pid: input.owner.pid,
							processIncarnation: input.owner.incarnation,
							cwd: input.cwd,
							stateRoot: input.stateRoot,
						},
					};
				},
				dispatch: promptLayer.dispatch,
				reconcile: promptLayer.reconcile,
			},
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, `endpoint-close-${marker ?? "none"}`);
			const { cwd, stateRoot } = registrations[0]!;
			const endpointPath = path.join(stateRoot, "sdk", `${childId}.json`);
			await fs.mkdir(path.dirname(endpointPath), { recursive: true });
			const url = new URL(server.url);
			url.protocol = "ws:";
			await Bun.write(
				endpointPath,
				JSON.stringify({ version: 1, sessionId: childId, pid: process.pid, url: url.toString(), token }),
			);
			const stat = await fs.stat(endpointPath, { bigint: true });
			const unsigned: Omit<SessionIndexEvent, "checksum"> = {
				type: "host_registered",
				sessionId: childId,
				locator: { cwd, worktreeRoot: null, stateRoot },
				endpointGeneration: 1,
				pid: process.pid,
				hostIncarnation,
				endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
				endpointFileId: `${stat.dev}:${stat.ino}`,
				...(marker ? { lifecycleRequestId: marker } : {}),
				version: SESSION_INDEX_EVENT_VERSION,
				indexSeq: 1,
				ts: Date.now(),
			};
			const indexFile = path.join(agentDir, "sdk", "sessions", "index.jsonl");
			await fs.mkdir(path.dirname(indexFile), { recursive: true });
			await Bun.write(
				indexFile,
				`${JSON.stringify({ ...unsigned, checksum: sessionIndexChecksum(unsigned) } as SessionIndexEvent)}\n`,
			);
			const closed = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			expect(closed).toMatchObject({ ok: true, result: { code: "spawn_child_closed", sessionId: childId } });
			if (marker) {
				// The host saw exactly one close carrying its own launch marker, and no
				// substrate signal was needed.
				expect(received).toHaveLength(1);
				expect(received[0]).toMatchObject({
					type: "control_request",
					operation: "session.close",
					input: { [BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD]: marker },
				});
				expect(probe.closes).toBe(0);
			} else {
				// Without the marker the host could not authorize a close, so nothing is
				// sent and the exact substrate close remains the path.
				expect(received).toEqual([]);
				expect(probe.closes).toBe(1);
			}
		} finally {
			await broker.stop();
			server.stop(true);
		}
	});

	it("never asks a host to close when its substrate identity is not re-proven", async () => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const calls: { pid: number; endpointGeneration: number; substrateClosesBefore: number }[] = [];
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: provider(probe),
			spawnPromptLayer: hostCloseLayer(probe, "accepted-exits", calls),
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, "mismatch-graceful-key");
			probe.verdict = "mismatch";
			const closed = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			expect(closed).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(calls).toEqual([]);
			expect(probe.closes).toBe(0);
		} finally {
			await broker.stop();
		}
	});

	it("retains uncertainty for a mismatched substrate identity and never closes it", async () => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: provider(probe),
			spawnPromptLayer: promptLayer,
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, "mismatch-key");
			probe.verdict = "mismatch";
			const closed = await broker.handleRequest("session.close", { sessionId: childId }, undefined);
			expect(closed).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			expect(probe.closes).toBe(0);
			const store = new SpawnAuthorityStore(agentDir, await getBrokerIdentityKey(agentDir));
			await store.open();
			const claim = store.claims().find(candidate => candidate.childId === childId);
			expect(store.authority(claim?.lifecycleIdentity ?? "")?.closeState).toBe("uncertain");
		} finally {
			await broker.stop();
		}
	});

	it("stores the orphan clock on master loss, clears it on recovery, and closes on expiry", async () => {
		const agentDir = await temp();
		const probe: ProviderProbe = { verdict: "verified", closes: 0 };
		const broker = new Broker({
			agentDir,
			masterCapabilityVerifier: verifier,
			spawnSubstrateProvider: provider(probe),
			spawnPromptLayer: promptLayer,
			masterOrphanGraceMs: 3_600_000,
		});
		await broker.start();
		try {
			const childId = await acceptedChild(broker, "orphan-key");
			// The fixture master has no live effective host row, so the first pass orphans it.
			await broker.reapSpawnOrphansOnce();
			const identityKeyHex = await getBrokerIdentityKey(agentDir);
			let store = new SpawnAuthorityStore(agentDir, identityKeyHex);
			await store.open();
			let claim = store.claims().find(candidate => candidate.childId === childId);
			const identity = claim?.lifecycleIdentity ?? "";
			const orphanedAt = store.authority(identity)?.orphanedAt;
			expect(orphanedAt).toBeDefined();
			// Within grace nothing closes.
			await broker.reapSpawnOrphansOnce();
			expect(probe.closes).toBe(0);
			// Restart with a tiny grace honors the ORIGINAL orphanedAt and closes.
			await broker.stop();
			const restarted = new Broker({
				agentDir,
				masterCapabilityVerifier: verifier,
				spawnSubstrateProvider: provider(probe),
				spawnPromptLayer: promptLayer,
				masterOrphanGraceMs: 1,
			});
			await restarted.start();
			try {
				await restarted.reapSpawnOrphansOnce();
				expect(probe.closes).toBe(1);
				store = new SpawnAuthorityStore(agentDir, identityKeyHex);
				await store.open();
				claim = store.claims().find(candidate => candidate.childId === childId);
				expect(claim?.state).toBe("closed");
				const authority = store.authority(identity);
				expect(authority?.closeState).toBe("closed");
				expect(authority?.orphanedAt).toBe(orphanedAt);
			} finally {
				await restarted.stop();
			}
		} finally {
			await broker.stop();
		}
	});
});
