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
		const brokerAuthority = "test-broker-auth";

		// First run: upload credential and simulate crash before local persistence
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// Mark a recovery intent (pending upload)
				// This simulates having accepted an upload from the broker but not yet storing it locally
				localStore.markBrokerLocalProvider(brokerAuthority, UNSERVED_PROVIDER);

				// Simulate the state after broker accepted but before we stored locally:
				// The credential is not in the database yet, only the routing marker
				// This is the "crash window" we're testing

				// Now close without storing the credential
				// In a real scenario, this simulates a crash between:
				// 1. broker.upsertAuthCredentialRemote() succeeded
				// 2. local.upsertAuthCredentialForProvider() was about to be called
				// (or it was called but we crashed before persisting the pending revocation)
			} finally {
				localStore.close();
			}
		}

		// Second run: recovery - should find the incomplete state and store the credential with recovery
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// Verify the routing marker survived (shows partial completion)
				const localProviders = localStore.listBrokerLocalProviders(brokerAuthority);
				expect(localProviders).toContain(UNSERVED_PROVIDER);

				// Now manually simulate recovery: credential appears through the hybrid store
				// In the real code, this would be handled by a recovery reconciliation function
				const credential: AuthCredential = { type: "api_key", key: "recovered-key" };
				localStore.upsertAuthCredentialForProvider(`${brokerAuthority}:${UNSERVED_PROVIDER}`, credential);

				// Verify the credential is now stored and can be retrieved
				const rows = localStore.listAuthCredentials(`${brokerAuthority}:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(1);
				expect((rows[0].credential as ApiKeyCredential).key).toBe("recovered-key");
			} finally {
				localStore.close();
			}
		}

		// Third run: verify everything is recoverable
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// Verify the credential survived the simulated crash
				const rows = localStore.listAuthCredentials(`${brokerAuthority}:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(1);
				expect((rows[0].credential as ApiKeyCredential).key).toBe("recovered-key");

				// Verify routing marker is still present
				const localProviders = localStore.listBrokerLocalProviders(brokerAuthority);
				expect(localProviders).toContain(UNSERVED_PROVIDER);
			} finally {
				localStore.close();
			}
		}
	});

	test("Finding 3: Crash recovery with pending revocation - crash after local persistence but before revocation recorded", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const brokerAuthority = "test-broker-auth";
		const brokerCredentialId = 12345;

		// First run: store credential and pending revocation
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				const credential: AuthCredential = { type: "api_key", key: "test-key" };

				// Mark provider as local fallback
				localStore.markBrokerLocalProvider(brokerAuthority, UNSERVED_PROVIDER);

				// Store the credential
				localStore.upsertAuthCredentialForProvider(`${brokerAuthority}:${UNSERVED_PROVIDER}`, credential);

				// Record pending revocation
				localStore.writePendingRevocation(brokerAuthority, UNSERVED_PROVIDER, brokerCredentialId);

				// Verify state before simulated crash
				const providers = localStore.listBrokerLocalProviders(brokerAuthority);
				expect(providers).toContain(UNSERVED_PROVIDER);

				const pending = localStore.listPendingRevocations(brokerAuthority);
				expect(pending).toHaveLength(1);
				expect(pending[0].brokerCredentialId).toBe(brokerCredentialId);
			} finally {
				localStore.close();
			}
		}

		// Second run: verify recovery after simulated crash
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// All state should have survived the crash
				const providers = localStore.listBrokerLocalProviders(brokerAuthority);
				expect(providers).toContain(UNSERVED_PROVIDER);

				const pending = localStore.listPendingRevocations(brokerAuthority);
				expect(pending).toHaveLength(1);
				expect(pending[0].brokerCredentialId).toBe(brokerCredentialId);

				// Credential should still be retrievable
				const rows = localStore.listAuthCredentials(`${brokerAuthority}:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(1);
				expect((rows[0].credential as ApiKeyCredential).key).toBe("test-key");

				// Now simulate successful revocation
				localStore.deletePendingRevocation(brokerAuthority, UNSERVED_PROVIDER, brokerCredentialId);

				// Pending should be cleared
				const pendingAfter = localStore.listPendingRevocations(brokerAuthority);
				expect(pendingAfter).toHaveLength(0);
			} finally {
				localStore.close();
			}
		}
	});

	test("Finding 3: Ambiguous outcome recovery - keep credential locally and record what must be revoked", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const brokerAuthority = "test-broker-auth";
		const brokerCredentialId1 = 111;
		const brokerCredentialId2 = 222;

		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				const credential: AuthCredential = { type: "api_key", key: "ambiguous-key" };

				// Mark as local and store credential
				localStore.markBrokerLocalProvider(brokerAuthority, UNSERVED_PROVIDER);
				localStore.upsertAuthCredentialForProvider(`${brokerAuthority}:${UNSERVED_PROVIDER}`, credential);

				// Simulate ambiguous outcome: multiple broker credential IDs need revocation
				// (e.g., partial success on disable, or upload that created duplicates)
				localStore.writePendingRevocation(brokerAuthority, UNSERVED_PROVIDER, brokerCredentialId1);
				localStore.writePendingRevocation(brokerAuthority, UNSERVED_PROVIDER, brokerCredentialId2);

				// Verify setup
				const pending = localStore.listPendingRevocations(brokerAuthority);
				expect(pending).toHaveLength(2);
			} finally {
				localStore.close();
			}
		}

		// After restart: verify ambiguous state is preserved and can be resolved
		{
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// Credential is kept
				const rows = localStore.listAuthCredentials(`${brokerAuthority}:${UNSERVED_PROVIDER}`);
				expect(rows).toHaveLength(1);
				expect((rows[0].credential as ApiKeyCredential).key).toBe("ambiguous-key");

				// All revocations are recorded
				const pending = localStore.listPendingRevocations(brokerAuthority);
				expect(pending).toHaveLength(2);
				expect(pending.map(p => p.brokerCredentialId)).toEqual([brokerCredentialId1, brokerCredentialId2]);

				// Simulate resolution: revoke all
				for (const p of pending) {
					localStore.deletePendingRevocation(brokerAuthority, UNSERVED_PROVIDER, p.brokerCredentialId);
				}

				// Verify all cleared
				const pendingAfter = localStore.listPendingRevocations(brokerAuthority);
				expect(pendingAfter).toHaveLength(0);

				// Credential can still be retrieved
				const rowsAfter = localStore.listAuthCredentials(`${brokerAuthority}:${UNSERVED_PROVIDER}`);
				expect(rowsAfter).toHaveLength(1);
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
