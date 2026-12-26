import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ApiKeyCredential, AuthCredential } from "../src";
import { type AuthBrokerClient, AuthStorage, SqliteAuthCredentialStore, startAuthBroker } from "../src";
import { HybridAuthCredentialStore } from "../src/auth-broker/hybrid-store";
import { AuthBrokerUnservedProviderError, type RemoteAuthCredentialStore } from "../src/auth-broker/remote-store";

const TOKEN = "test-bearer";
const UNSERVED_PROVIDER = "test-unserved-provider";

describe("Auth broker fallback with recovery", () => {
	let tempDir = "";
	let brokerStore: SqliteAuthCredentialStore;
	let brokerStorage: AuthStorage;
	let handle: Awaited<ReturnType<typeof startAuthBroker>> | undefined;
	let brokerUrl: string;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-fallback-recovery-"));
		brokerStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		brokerStorage = new AuthStorage(brokerStore);
		handle = await startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [TOKEN],
			disableRefresher: true,
		});
		brokerUrl = handle.url;
	});

	afterEach(async () => {
		await handle?.close();
		brokerStorage?.close();
		brokerStore?.close();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	test("Finding 1: Credentials isolated by broker authority with two hybrid stores on same agent.db", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const brokerAuthorityA = "broker-authority-a";
		const brokerAuthorityB = "broker-authority-b";

		// Create a mock broker store A
		const mockBrokerA = {
			client: { baseUrl: "http://broker-a" } as AuthBrokerClient,
			listAuthCredentials: () => [],
			upsertAuthCredentialForProvider: async (provider: string, _credential: AuthCredential) => {
				if (provider === UNSERVED_PROVIDER) {
					throw new AuthBrokerUnservedProviderError(provider, []);
				}
				return [];
			},
			upsertAuthCredentialRemote: async (provider: string, _credential: AuthCredential) => {
				if (provider === UNSERVED_PROVIDER) {
					throw new AuthBrokerUnservedProviderError(provider, []);
				}
				return [];
			},
			replaceAuthCredentialsForProvider: () => [],
			replaceAuthCredentialsRemote: async () => [],
			deleteAuthCredentialsForProvider: () => {},
			deleteAuthCredentialsRemote: async () => {},
			close: () => {},
			refreshSnapshot: async () => {},
			onSnapshotChanged: (_callback: () => void) => () => {},
			disableCredentialsById: async () => {},
		} as any as RemoteAuthCredentialStore;

		// Create a mock broker store B
		const mockBrokerB = {
			client: { baseUrl: "http://broker-b" } as AuthBrokerClient,
			listAuthCredentials: () => [],
			upsertAuthCredentialForProvider: async (provider: string, _credential: AuthCredential) => {
				if (provider === UNSERVED_PROVIDER) {
					throw new AuthBrokerUnservedProviderError(provider, []);
				}
				return [];
			},
			upsertAuthCredentialRemote: async (provider: string, _credential: AuthCredential) => {
				if (provider === UNSERVED_PROVIDER) {
					throw new AuthBrokerUnservedProviderError(provider, []);
				}
				return [];
			},
			replaceAuthCredentialsForProvider: () => [],
			replaceAuthCredentialsRemote: async () => [],
			deleteAuthCredentialsForProvider: () => {},
			deleteAuthCredentialsRemote: async () => {},
			close: () => {},
			refreshSnapshot: async () => {},
			onSnapshotChanged: (_callback: () => void) => () => {},
			disableCredentialsById: async () => {},
		} as any as RemoteAuthCredentialStore;

		// Create shared local store
		const localStore = await SqliteAuthCredentialStore.open(dbPath);

		try {
			// Create two hybrid stores with different broker authorities, sharing the same local store
			const hybridA = new HybridAuthCredentialStore({
				broker: mockBrokerA,
				local: localStore,
				brokerAuthority: brokerAuthorityA,
			});

			const hybridB = new HybridAuthCredentialStore({
				broker: mockBrokerB,
				local: localStore,
				brokerAuthority: brokerAuthorityB,
			});

			const credentialA: AuthCredential = { type: "api_key", key: "key-from-broker-a" };
			const credentialB: AuthCredential = { type: "api_key", key: "key-from-broker-b" };

			// Store credential for UNSERVED_PROVIDER through hybrid A (will fall back to local)
			await hybridA.upsertAuthCredentialRemote(UNSERVED_PROVIDER, credentialA);

			// Store credential for the same provider through hybrid B (will fall back to local)
			await hybridB.upsertAuthCredentialRemote(UNSERVED_PROVIDER, credentialB);

			// Verify: hybrid A should only see A's credential
			const credentialsA = hybridA.listAuthCredentials(UNSERVED_PROVIDER);
			expect(credentialsA).toHaveLength(1);
			expect((credentialsA[0].credential as ApiKeyCredential).key).toBe("key-from-broker-a");

			// Verify: hybrid B should only see B's credential
			const credentialsB = hybridB.listAuthCredentials(UNSERVED_PROVIDER);
			expect(credentialsB).toHaveLength(1);
			expect((credentialsB[0].credential as ApiKeyCredential).key).toBe("key-from-broker-b");

			// Verify: listing all from A returns only A's credentials
			const allA = hybridA.listAuthCredentials();
			expect(allA.every(c => !c.provider.includes(brokerAuthorityB))).toBe(true);

			// Verify: listing all from B returns only B's credentials
			const allB = hybridB.listAuthCredentials();
			expect(allB.every(c => !c.provider.includes(brokerAuthorityA))).toBe(true);

			// Verify: direct local store access with qualified names shows isolation
			const aRows = localStore.listAuthCredentials(`${brokerAuthorityA}:${UNSERVED_PROVIDER}`);
			const bRows = localStore.listAuthCredentials(`${brokerAuthorityB}:${UNSERVED_PROVIDER}`);
			expect(aRows).toHaveLength(1);
			expect(bRows).toHaveLength(1);
			expect((aRows[0].credential as ApiKeyCredential).key).toBe("key-from-broker-a");
			expect((bRows[0].credential as ApiKeyCredential).key).toBe("key-from-broker-b");

			hybridA.close();
			hybridB.close();
		} finally {
			localStore.close();
		}
	});

	test("Finding 3: Crash recovery with broker-to-local fallback - crash after broker accepts but before local persistence", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const credential: AuthCredential = { type: "api_key", key: "test-credential" };

		// First run: start upload, write intent, then crash before local persistence
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				const mockBroker = {
					client: { baseUrl: brokerUrl },
					listAuthCredentials: () => [],
					upsertAuthCredentialRemote: async () => {
						// Broker returns unserved - this is what we're testing
						throw new AuthBrokerUnservedProviderError(UNSERVED_PROVIDER, [
							{
								id: 999,
								provider: UNSERVED_PROVIDER,
								credential: { type: "api_key", key: "test" },
								identityKey: null,
							},
						]);
					},
					disableCredentialsById: async () => {},
					refreshSnapshot: async () => {},
					onSnapshotChanged: (_callback: () => void) => () => {},
					close: () => {},
				} as any as RemoteAuthCredentialStore;

				const hybrid = new HybridAuthCredentialStore({
					broker: mockBroker,
					local: localStore,
					brokerAuthority: "test-broker",
				});

				// Spy on the local store method to simulate crash before persistence
				localStore.upsertAuthCredentialForProvider = () => {
					throw new Error("Simulated crash before local persistence");
				};

				// Attempt upload (will crash before persistence)
				try {
					await hybrid.upsertAuthCredentialRemote(UNSERVED_PROVIDER, credential);
				} catch (error) {
					// Expected: simulated crash
					expect(error instanceof Error && error.message.includes("Simulated crash")).toBe(true);
				}

				// Verify the fallback intent was written before the crash
				const intents = localStore.listFallbackIntents("test-broker");
				expect(intents).toHaveLength(1);
				expect(intents[0].provider).toBe(UNSERVED_PROVIDER);
				expect(intents[0].mode).toBe("upsert");

				hybrid.close();
			} finally {
				localStore.close();
			}
		}

		// Second run: open store and verify intent survived, then reconcile
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// Verify the intent survived
				const intents = localStore.listFallbackIntents("test-broker");
				expect(intents).toHaveLength(1);

				// Create a broker that doesn't serve the provider
				const mockBroker = {
					client: { baseUrl: brokerUrl },
					listAuthCredentials: () => {
						// Return empty list to simulate provider not served by broker
						return [];
					},
					disableCredentialsById: async () => {},
					refreshSnapshot: async () => {},
					onSnapshotChanged: (_callback: () => void) => () => {},
					close: () => {},
					waitForReady: async () => {}, // Will trigger reconciliation
				} as any as RemoteAuthCredentialStore;

				const hybrid = new HybridAuthCredentialStore({
					broker: mockBroker,
					local: localStore,
					brokerAuthority: "test-broker",
				});

				// The interrupted transaction lost the broker IDs; an empty snapshot is not proof of revocation.
				await expect(hybrid.waitForReady?.()).rejects.toThrow("re-sync");

				// Preserve unresolved metadata without taking custody of the credential payload.
				const intentsAfter = localStore.listFallbackIntents("test-broker");
				expect(intentsAfter).toHaveLength(1);
				expect(intentsAfter[0]).toEqual({ provider: UNSERVED_PROVIDER, mode: "upsert" });

				// No usable fallback may be created with unknown remote revocation identity.
				const rows = localStore.listAuthCredentials(`test-broker:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(0);

				// Startup remains blocked rather than enabling local logout of an untracked broker copy.
				const localProviders = localStore.listBrokerLocalProviders("test-broker");
				expect(localProviders).not.toContain(UNSERVED_PROVIDER);

				hybrid.close();
			} finally {
				localStore.close();
			}
		}
	});

	test("Finding 3: a failure inside the local fallback commits nothing and leaves the intent for reconciliation", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const credential: AuthCredential = { type: "api_key", key: "atomic-test-key" };
		const unservedBroker = (extra: Record<string, unknown> = {}) =>
			({
				client: { baseUrl: brokerUrl },
				listAuthCredentials: () => [],
				upsertAuthCredentialRemote: async () => {
					throw new AuthBrokerUnservedProviderError(UNSERVED_PROVIDER, [
						{
							id: 999,
							provider: UNSERVED_PROVIDER,
							credential: { type: "api_key", key: "x" },
							identityKey: null,
						},
					]);
				},
				disableCredentialsById: async () => {},
				refreshSnapshot: async () => {},
				onSnapshotChanged: (_callback: () => void) => () => {},
				close: () => {},
				...extra,
			}) as any as RemoteAuthCredentialStore;

		// First run: the marker and the credential are written, then recording the pending
		// revocation fails, as a crash between those writes would.
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				const hybrid = new HybridAuthCredentialStore({
					broker: unservedBroker(),
					local: localStore,
					brokerAuthority: "test-broker",
				});
				localStore.writePendingRevocation = () => {
					throw new Error("Simulated crash before pending revocation");
				};
				await expect(hybrid.upsertAuthCredentialRemote(UNSERVED_PROVIDER, credential)).rejects.toThrow(
					"Simulated crash before pending revocation",
				);
				hybrid.close();
			} finally {
				localStore.close();
			}
		}

		// Nothing from the failed fallback is committed; only the intent remains.
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				expect(localStore.listBrokerLocalProviders("test-broker")).not.toContain(UNSERVED_PROVIDER);
				expect(localStore.listAuthCredentials(`test-broker:${UNSERVED_PROVIDER}`)).toHaveLength(0);
				expect(localStore.listPendingRevocations("test-broker")).toHaveLength(0);
				expect(localStore.listFallbackIntents("test-broker").map(intent => intent.provider)).toEqual([
					UNSERVED_PROVIDER,
				]);

				// The next start preserves the uncertain operation and requires broker-side recovery.
				const hybrid = new HybridAuthCredentialStore({
					broker: unservedBroker({ waitForReady: async () => {} }),
					local: localStore,
					brokerAuthority: "test-broker",
				});
				await expect(hybrid.waitForReady?.()).rejects.toThrow("re-sync");
				expect(localStore.listBrokerLocalProviders("test-broker")).not.toContain(UNSERVED_PROVIDER);
				const rows = localStore.listAuthCredentials(`test-broker:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(0);
				expect(localStore.listFallbackIntents("test-broker")).toHaveLength(1);
				expect(localStore.listFallbackIntents("test-broker")[0]).toEqual({
					provider: UNSERVED_PROVIDER,
					mode: "upsert",
				});
				hybrid.close();
			} finally {
				localStore.close();
			}
		}
	});

	test("Finding 3: Interrupted fallback blocks logout without pretending a snapshot revoked hidden copies", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const credential: AuthCredential = { type: "api_key", key: "logout-test-key" };

		// First run: upload that crashes before local persistence
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				const mockBroker = {
					client: { baseUrl: brokerUrl },
					listAuthCredentials: () => [],
					upsertAuthCredentialRemote: async () => {
						// Broker returns unserved - this is what we're testing
						throw new AuthBrokerUnservedProviderError(UNSERVED_PROVIDER, [
							{
								id: 999,
								provider: UNSERVED_PROVIDER,
								credential: { type: "api_key", key: "test" },
								identityKey: null,
							},
						]);
					},
					disableCredentialsById: async () => {},
					refreshSnapshot: async () => {},
					onSnapshotChanged: (_callback: () => void) => () => {},
					close: () => {},
				} as any as RemoteAuthCredentialStore;

				const hybrid = new HybridAuthCredentialStore({
					broker: mockBroker,
					local: localStore,
					brokerAuthority: "test-broker",
				});

				// Simulate crash by throwing before persistence
				localStore.upsertAuthCredentialForProvider = () => {
					throw new Error("Simulated crash");
				};

				await expect(hybrid.upsertAuthCredentialRemote(UNSERVED_PROVIDER, credential)).rejects.toThrow(
					"Simulated crash",
				);

				hybrid.close();
			} finally {
				localStore.close();
			}
		}

		// Second run: reconciliation + logout
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// Track whether broker.deleteAuthCredentialsRemote was called
				let deleteCalled = false;
				let deleteCalledProvider = "";

				const mockBroker = {
					client: { baseUrl: brokerUrl },
					listAuthCredentials: () => [], // Broker doesn't serve
					disableCredentialsById: async () => {},
					refreshSnapshot: async () => {},
					onSnapshotChanged: (_callback: () => void) => () => {},
					close: () => {},
					waitForReady: async () => {}, // Will trigger reconciliation
					deleteAuthCredentialsRemote: async (provider: string) => {
						deleteCalled = true;
						deleteCalledProvider = provider;
					},
				} as any as RemoteAuthCredentialStore;

				const hybrid = new HybridAuthCredentialStore({
					broker: mockBroker,
					local: localStore,
					brokerAuthority: "test-broker",
				});

				await expect(hybrid.waitForReady?.()).rejects.toThrow("re-sync");

				// Preserve the uncertain operation, not its credential.
				const intents = localStore.listFallbackIntents("test-broker");
				expect(intents).toHaveLength(1);
				expect(intents[0]).toEqual({ provider: UNSERVED_PROVIDER, mode: "upsert" });

				const rows = localStore.listAuthCredentials(`test-broker:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(0);

				// Snapshot-based logout cannot revoke IDs which are absent from the snapshot.
				await expect(hybrid.deleteAuthCredentialsRemote(UNSERVED_PROVIDER, "user logout")).rejects.toThrow(
					"re-sync",
				);

				expect(deleteCalled).toBe(false);
				expect(deleteCalledProvider).toBe("");
				expect(localStore.listFallbackIntents("test-broker")[0]).toEqual({
					provider: UNSERVED_PROVIDER,
					mode: "upsert",
				});

				// After logout, credential should be gone
				const rowsAfter = localStore.listAuthCredentials(`test-broker:${UNSERVED_PROVIDER}`);
				expect(rowsAfter).toHaveLength(0);

				// Provider should no longer be marked local
				const localProviders = localStore.listBrokerLocalProviders("test-broker");
				expect(localProviders).not.toContain(UNSERVED_PROVIDER);

				hybrid.close();
			} finally {
				localStore.close();
			}
		}
	});

	test("Finding 1: v5→v6 migration preserves local provider markers with legacy authority", async () => {
		const dbPath = path.join(tempDir, "agent-migration.db");

		// Step 1: Create old-schema database with v5 marker (no broker_authority column)
		{
			const db = new Database(dbPath);
			try {
				// Create schema version table
				db.run(`
					CREATE TABLE auth_schema_version (
						id INTEGER PRIMARY KEY CHECK (id = 1),
						version INTEGER NOT NULL
					)
				`);
				db.run("INSERT INTO auth_schema_version (id, version) VALUES (1, 5)");

				// Create the old v5 schema (provider as PK without broker_authority)
				db.run(`
					CREATE TABLE auth_broker_local_providers (
						provider TEXT PRIMARY KEY,
						created_at INTEGER NOT NULL
					)
				`);
				db.run(
					`
					INSERT INTO auth_broker_local_providers (provider, created_at)
					VALUES (?, ?)
				`,
					[UNSERVED_PROVIDER, Math.floor(Date.now() / 1000)],
				);
			} finally {
				db.close();
			}
		}

		// Step 2: Open with new code, triggering migration
		const local = await SqliteAuthCredentialStore.open(dbPath);
		try {
			// Step 3: Verify marker survived migration with legacy authority
			// The migration uses "legacy-default" as the authority for old markers
			const legacyAuthority = "legacy-default";
			const localProviders = local.listBrokerLocalProviders(legacyAuthority);
			expect(localProviders).toContain(UNSERVED_PROVIDER);
		} finally {
			local.close();
		}
	});

	test("Finding 3: Retain unverifiable pending revocations on store open without an ID-only retry", async () => {
		const dbPath = path.join(tempDir, "agent-retry.db");
		const brokerAuthority = "test-broker-auth";
		const brokerCredentialId = 54321;

		// Setup: Store with pending revocation
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				const credential: AuthCredential = { type: "api_key", key: "retry-key" };

				localStore.markBrokerLocalProvider(brokerAuthority, UNSERVED_PROVIDER);
				localStore.upsertAuthCredentialForProvider(`${brokerAuthority}:${UNSERVED_PROVIDER}`, credential);
				localStore.writePendingRevocation(brokerAuthority, UNSERVED_PROVIDER, brokerCredentialId);

				const pending = localStore.listPendingRevocations(brokerAuthority);
				expect(pending).toHaveLength(1);
			} finally {
				localStore.close();
			}
		}

		// Reopen and test retry mechanism
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				let disables = 0;
				const mockBroker = {
					client: { baseUrl: brokerUrl },
					listAuthCredentials: () => [],
					disableCredentialsById: async (ids: number[]) => {
						disables++;
						expect(ids).toContain(brokerCredentialId);
					},
					close: () => {},
					refreshSnapshot: async () => {},
					onSnapshotChanged: (_callback: () => void) => () => {},
				} as any as RemoteAuthCredentialStore;

				const hybrid = new HybridAuthCredentialStore({
					broker: mockBroker,
					local: localStore,
					brokerAuthority: brokerAuthority,
				});

				// retryPendingRevocations should be called after construction
				await hybrid.retryPendingRevocations();

				// No original-row provenance: retain the journal and never send a mutation.
				const pending = localStore.listPendingRevocations(brokerAuthority);
				expect(pending).toEqual([{ provider: UNSERVED_PROVIDER, brokerCredentialId }]);
				expect(disables).toBe(0);

				hybrid.close();
			} finally {
				localStore.close();
			}
		}
	});

	test("hybrid store binds legacy fallback credentials locally before an endpoint move", async () => {
		const localStore = await SqliteAuthCredentialStore.open(path.join(tempDir, "hybrid-origin.db"));
		const brokerAuthority = "hybrid-origin-authority";
		const mockBroker = {
			client: { baseUrl: "http://hybrid-origin" } as AuthBrokerClient,
			listAuthCredentials: () => [],
			upsertAuthCredentialRemote: async (provider: string) => {
				throw new AuthBrokerUnservedProviderError(provider, []);
			},
			getCache: () => null,
			setCache: () => {},
			refreshSnapshot: async () => {},
			onSnapshotChanged: (_callback: () => void) => () => {},
			close: () => {},
		} as unknown as RemoteAuthCredentialStore;
		const hybrid = new HybridAuthCredentialStore({
			broker: mockBroker,
			local: localStore,
			brokerAuthority,
		});
		const storage = new AuthStorage(hybrid);
		try {
			const credential: AuthCredential = { type: "api_key", key: "local-fallback" };
			await hybrid.upsertAuthCredentialRemote(UNSERVED_PROVIDER, credential);
			await storage.reload();
			const oldBase = "https://old.fallback.example/v1";
			const oldOrigin = "https://old.fallback.example";
			const transition = await storage.beginCredentialOriginTransition(UNSERVED_PROVIDER, oldBase);
			expect(transition.bound).toBe(1);
			await transition.verify();
			await transition.release();
			const qualified = `${brokerAuthority}:${UNSERVED_PROVIDER}`;
			expect(localStore.listAuthCredentials(qualified).map(row => row.credential)).toEqual([
				{ ...credential, origin: oldOrigin },
			]);

			// A row added after the transition still pins to the old origin under the final commit lock.
			localStore.upsertAuthCredentialForProvider(qualified, { type: "api_key", key: "late-local" });
			let committed = false;
			storage.underCredentialWriteLockWithOriginPin(UNSERVED_PROVIDER, oldBase, () => {
				committed = true;
			});
			expect(committed).toBe(true);
			expect(localStore.listAuthCredentials(qualified).map(row => row.credential)).toEqual([
				{ ...credential, origin: oldOrigin },
				{ type: "api_key", key: "late-local", origin: oldOrigin },
			]);
		} finally {
			storage.close();
		}
	});
});
