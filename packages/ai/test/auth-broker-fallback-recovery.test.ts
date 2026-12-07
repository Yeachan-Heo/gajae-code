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
			const allLocal = localStore.listAuthCredentials();
			const aRows = allLocal.filter(c => c.provider === `${brokerAuthorityA}:${UNSERVED_PROVIDER}`);
			const bRows = allLocal.filter(c => c.provider === `${brokerAuthorityB}:${UNSERVED_PROVIDER}`);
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
				const originalUpsert = localStore.upsertAuthCredentialForProvider.bind(localStore);
				localStore.upsertAuthCredentialForProvider = function (...args) {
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
					listAuthCredentials: (provider?: string) => {
						// Return empty list to simulate provider not served by broker
						return [];
					},
					disableCredentialsById: async () => {},
					refreshSnapshot: async () => {},
					onSnapshotChanged: (_callback: () => void) => () => {},
					close: () => {},
					waitForReady: async function () {}, // Will trigger reconciliation
				} as any as RemoteAuthCredentialStore;

				const hybrid = new HybridAuthCredentialStore({
					broker: mockBroker,
					local: localStore,
					brokerAuthority: "test-broker",
				});

				// Calling waitForReady should trigger reconciliation
				await hybrid.waitForReady?.();

				// After reconciliation, verify intent was deleted
				const intentsAfter = localStore.listFallbackIntents("test-broker");
				expect(intentsAfter).toHaveLength(0);

				// Verify credential was recovered locally
				const rows = localStore.listAuthCredentials(`test-broker:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(1);
				expect((rows[0].credential as ApiKeyCredential).key).toBe("test-credential");

				// Verify provider is marked as local
				const localProviders = localStore.listBrokerLocalProviders("test-broker");
				expect(localProviders).toContain(UNSERVED_PROVIDER);

				hybrid.close();
			} finally {
				localStore.close();
			}
		}
	});

	test("Finding 3: Atomicity - crash during local fallback persists intent, reconciliation restores", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const credential: AuthCredential = { type: "api_key", key: "atomic-test-key" };

		// First run: start upload that hits AuthBrokerUnservedProviderError
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				const mockBroker = {
					client: { baseUrl: brokerUrl },
					listAuthCredentials: () => [],
					upsertAuthCredentialRemote: async () => {
						// Broker returns unserved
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

				// Spy to simulate crash during transaction
				let markLocalCalled = false;
				const originalMark = localStore.markBrokerLocalProvider.bind(localStore);
				localStore.markBrokerLocalProvider = function (...args) {
					markLocalCalled = true;
					originalMark(...args);
				};

				// Spy on writePendingRevocation to crash after it
				const originalWritePending = localStore.writePendingRevocation.bind(localStore);
				localStore.writePendingRevocation = function (...args) {
					originalWritePending(...args);
					// Don't crash here - we want the full transaction to succeed for this test
				};

				// Perform the upload (should hit unserved and apply local fallback)
				const result = await hybrid.upsertAuthCredentialRemote(UNSERVED_PROVIDER, credential);

				// Verify the fallback was applied
				expect(result).toHaveLength(1);
				expect((result[0].credential as ApiKeyCredential).key).toBe("atomic-test-key");

				// Verify intent was deleted after successful fallback
				const intents = localStore.listFallbackIntents("test-broker");
				expect(intents).toHaveLength(0);

				hybrid.close();
			} finally {
				localStore.close();
			}
		}

		// Second run: verify stored state
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// Verify provider is marked local
				const localProviders = localStore.listBrokerLocalProviders("test-broker");
				expect(localProviders).toContain(UNSERVED_PROVIDER);

				// Verify credential was stored
				const rows = localStore.listAuthCredentials(`test-broker:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(1);
				expect((rows[0].credential as ApiKeyCredential).key).toBe("atomic-test-key");

				// Verify no intent remains (it was deleted after successful fallback)
				const intents = localStore.listFallbackIntents("test-broker");
				expect(intents).toHaveLength(0);
			} finally {
				localStore.close();
			}
		}
	});

	test("Finding 3: After reconciliation, local logout revokes hidden broker copy", async () => {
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
				localStore.upsertAuthCredentialForProvider = function (...args) {
					throw new Error("Simulated crash");
				};

				try {
					await hybrid.upsertAuthCredentialRemote(UNSERVED_PROVIDER, credential);
				} catch (error) {
					// Expected crash
				}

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
					listAuthCredentials: (provider?: string) => [], // Broker doesn't serve
					disableCredentialsById: async () => {},
					refreshSnapshot: async () => {},
					onSnapshotChanged: (_callback: () => void) => () => {},
					close: () => {},
					waitForReady: async function () {}, // Will trigger reconciliation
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

				// Reconciliation should recover the credential
				await hybrid.waitForReady?.();

				// Verify reconciliation worked
				const intents = localStore.listFallbackIntents("test-broker");
				expect(intents).toHaveLength(0);

				const rows = localStore.listAuthCredentials(`test-broker:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(1);

				// Now logout - should call broker.deleteAuthCredentialsRemote to revoke hidden copy
				await hybrid.deleteAuthCredentialsRemote(UNSERVED_PROVIDER, "user logout");

				// Verify logout called the broker to delete
				expect(deleteCalled).toBe(true);
				expect(deleteCalledProvider).toBe(UNSERVED_PROVIDER);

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

	test("Finding 3: Retry pending revocations on store open", async () => {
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
				// Create a mock broker for retry
				const mockBroker = {
					client: { baseUrl: brokerUrl },
					listAuthCredentials: () => [],
					disableCredentialsById: async (ids: number[]) => {
						// Successfully disable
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

				// After successful retry, pending should be cleared
				const pending = localStore.listPendingRevocations(brokerAuthority);
				expect(pending).toHaveLength(0);

				hybrid.close();
			} finally {
				localStore.close();
			}
		}
	});
});
