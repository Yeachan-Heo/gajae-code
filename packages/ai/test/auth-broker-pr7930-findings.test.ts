import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ApiKeyCredential, AuthCredential } from "../src";
import { AuthStorage, SqliteAuthCredentialStore, startAuthBroker } from "../src";
import { HybridAuthCredentialStore } from "../src/auth-broker/hybrid-store";

const TOKEN = "test-bearer";
const UNSERVED = "test-unserved-provider";
const TEST_BROKER_AUTHORITY = "test-broker-authority";

describe("PR #7930 Findings - Comprehensive tests", () => {
	let tempDir = "";
	let brokerStore: SqliteAuthCredentialStore;
	let brokerStorage: AuthStorage;
	let handle: Awaited<ReturnType<typeof startAuthBroker>> | undefined;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-pr7930-findings-"));
		brokerStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		brokerStorage = new AuthStorage(brokerStore);
		handle = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [TOKEN],
			disableRefresher: true,
		});
	});

	afterEach(async () => {
		await handle?.close();
		brokerStorage?.close();
		brokerStore?.close();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	test("BLOCKING: ProbeParks - v5→v6 migration must preserve local provider markers", async () => {
		const dbPath = path.join(tempDir, "agent.db");

		// Step 1: Create old-schema database with v5 marker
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
					[UNSERVED, Math.floor(Date.now() / 1000)],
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
			expect(localProviders).toContain(UNSERVED);
		} finally {
			local.close();
		}
	});

	test("P2-5: Snowykr - unmarkBrokerLocalProviderIfEmpty prevents race condition", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const local = await SqliteAuthCredentialStore.open(dbPath);
		try {
			// Mark a provider as local
			local.markBrokerLocalProvider(TEST_BROKER_AUTHORITY, UNSERVED);
			expect(local.listBrokerLocalProviders(TEST_BROKER_AUTHORITY)).toContain(UNSERVED);

			// Unmark should work atomically without race condition
			const stillHasRows = local.unmarkBrokerLocalProviderIfEmpty(TEST_BROKER_AUTHORITY, UNSERVED);
			expect(stillHasRows).toBe(false);
			expect(local.listBrokerLocalProviders(TEST_BROKER_AUTHORITY)).not.toContain(UNSERVED);
		} finally {
			local.close();
		}
	});

	test("Finding 1: Credentials isolated by broker authority - two brokers, same provider", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const brokerAuthorityA = "broker-a-authority";
		const brokerAuthorityB = "broker-b-authority";

		// Create local store (shared)
		const localStore = await SqliteAuthCredentialStore.open(dbPath);

		try {
			const credentialA: AuthCredential = { type: "api_key", key: "key-from-broker-a" };
			const credentialB: AuthCredential = { type: "api_key", key: "key-from-broker-b" };

			// Simulate broker A storing a credential for UNSERVED provider
			localStore.markBrokerLocalProvider(brokerAuthorityA, UNSERVED);
			const rowsA = localStore.upsertAuthCredentialForProvider(`${brokerAuthorityA}:${UNSERVED}`, credentialA);
			const idA = rowsA[0].id;

			// Simulate broker B storing a different credential for the same UNSERVED provider
			localStore.markBrokerLocalProvider(brokerAuthorityB, UNSERVED);
			const rowsB = localStore.upsertAuthCredentialForProvider(`${brokerAuthorityB}:${UNSERVED}`, credentialB);
			const idB = rowsB[0].id;

			// Verify both are stored
			expect(idA).not.toBe(idB);
			expect(localStore.listBrokerLocalProviders(brokerAuthorityA)).toContain(UNSERVED);
			expect(localStore.listBrokerLocalProviders(brokerAuthorityB)).toContain(UNSERVED);

			// Verify credentials are isolated: broker A's query returns only A's credential
			const aRows = localStore
				.listAuthCredentials()
				.filter(row => row.provider === `${brokerAuthorityA}:${UNSERVED}`);
			expect(aRows.length).toBe(1);
			expect((aRows[0].credential as ApiKeyCredential).key).toBe("key-from-broker-a");

			// Verify broker B's credential is separate
			const bRows = localStore
				.listAuthCredentials()
				.filter(row => row.provider === `${brokerAuthorityB}:${UNSERVED}`);
			expect(bRows.length).toBe(1);
			expect((bRows[0].credential as ApiKeyCredential).key).toBe("key-from-broker-b");

			// Verify no cross-contamination: unqualified queries return nothing
			const unqualifiedRows = localStore.listAuthCredentials().filter(row => row.provider === UNSERVED);
			expect(unqualifiedRows.length).toBe(0);
		} finally {
			localStore.close();
		}
	});

	test("Finding 2: Refresh routing cache before mutations - stale cache detection", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const localStore = await SqliteAuthCredentialStore.open(dbPath);

		try {
			const credential: AuthCredential = { type: "api_key", key: "test-key" };
			const qualifiedProvider = `${TEST_BROKER_AUTHORITY}:${UNSERVED}`;

			// Instance 1: Create store before provider is marked as local
			// Use a mock broker that tracks calls
			let brokerDeleteCalled = false;
			const mockBroker = {
				deleteAuthCredentialsForProvider: () => {
					brokerDeleteCalled = true;
				},
				listAuthCredentials: () => [],
				close: () => {},
				refreshSnapshot: async () => {},
				onSnapshotChanged: (_callback: () => void) => () => {},
			} as any;

			const instance1 = new HybridAuthCredentialStore({
				broker: mockBroker,
				local: localStore,
				brokerAuthority: TEST_BROKER_AUTHORITY,
			});

			// Verify at this point provider is NOT marked as local
			expect(localStore.listBrokerLocalProviders(TEST_BROKER_AUTHORITY)).not.toContain(UNSERVED);

			// Instance 2: Mark provider as local (simulating another process)
			localStore.markBrokerLocalProvider(TEST_BROKER_AUTHORITY, UNSERVED);
			localStore.upsertAuthCredentialForProvider(qualifiedProvider, credential);

			// Now call deleteAuthCredentialsForProvider
			// The key behavior: it should refresh routing and discover UNSERVED is local
			// So it should delete from local, NOT call broker.deleteAuthCredentialsForProvider
			instance1.deleteAuthCredentialsForProvider(UNSERVED, "test");

			// Verify broker delete was NOT called (would have been if refresh didn't happen)
			expect(brokerDeleteCalled).toBe(false);

			// Verify the credential is actually deleted from local
			const credentialsAfter = localStore.listAuthCredentials();
			const stillExists = credentialsAfter.some(c => c.provider === qualifiedProvider);
			expect(stillExists).toBe(false);

			instance1.close();
		} finally {
			localStore.close();
		}
	});

	test("Finding 3: Crash recovery for broker-to-local fallback", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const localStore = await SqliteAuthCredentialStore.open(dbPath);

		try {
			const credential: AuthCredential = { type: "api_key", key: TOKEN };

			// Simulate crash scenario: provider marked as local and pending revocation recorded
			// but credential might not be stored yet
			localStore.markBrokerLocalProvider(TEST_BROKER_AUTHORITY, UNSERVED);
			// Record a pending revocation (this happens before credential is stored in upsertAuthCredentialRemote)
			const brokerCredentialId = 12345;
			localStore.writePendingRevocation(TEST_BROKER_AUTHORITY, UNSERVED, brokerCredentialId);

			// Store the credential
			const rows = localStore.upsertAuthCredentialForProvider(`${TEST_BROKER_AUTHORITY}:${UNSERVED}`, credential);
			const storedId = rows[0].id;

			// Verify state before "crash"
			expect(localStore.listBrokerLocalProviders(TEST_BROKER_AUTHORITY)).toContain(UNSERVED);
			const pendingBefore = localStore.listPendingRevocations(TEST_BROKER_AUTHORITY);
			expect(pendingBefore.some(p => p.brokerCredentialId === brokerCredentialId)).toBe(true);

			localStore.close();

			// Reopen after "crash" - recovery should work
			const recoveredStore = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// Verify provider is still marked as local (routing survived crash)
				expect(recoveredStore.listBrokerLocalProviders(TEST_BROKER_AUTHORITY)).toContain(UNSERVED);

				// Verify credential survived crash
				const credentials = recoveredStore.listAuthCredentials();
				const recoveredCred = credentials.find(c => c.id === storedId);
				expect(recoveredCred).toBeDefined();
				expect((recoveredCred?.credential as ApiKeyCredential).key).toBe(TOKEN);

				// Verify pending revocation is still there (will be retried)
				const pendingAfter = recoveredStore.listPendingRevocations(TEST_BROKER_AUTHORITY);
				expect(pendingAfter.some(p => p.brokerCredentialId === brokerCredentialId)).toBe(true);
			} finally {
				recoveredStore.close();
			}
		} finally {
			localStore.close();
		}
	});
});
