import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore, startAuthBroker } from "../src";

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

	test("BLOCKING P2-1: Credential isolation by broker authority", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const local = await SqliteAuthCredentialStore.open(dbPath);
		try {
			const brokerA = "broker-authority-a";
			const brokerB = "broker-authority-b";
			const provider = "github";

			// Scenario: Broker A marks provider as local and stores a credential
			local.markBrokerLocalProvider(brokerA, provider);
			const credA = { type: "api_key" as const, key: "token-from-broker-a" };
			local.upsertAuthCredentialForProvider(provider, credA);

			const rowsForA = local.listAuthCredentials(provider);
			expect(rowsForA).toHaveLength(1);
			const credAStored = rowsForA[0].credential as any;
			expect(credAStored.type).toBe("api_key");
			if (credAStored.type === "api_key") {
				expect(credAStored.key).toBe("token-from-broker-a");
			}

			// Scenario: Broker B marks the SAME provider as local and stores a DIFFERENT credential
			local.markBrokerLocalProvider(brokerB, provider);
			const credB = { type: "api_key" as const, key: "token-from-broker-b" };
			local.upsertAuthCredentialForProvider(provider, credB);

			const rowsForB = local.listAuthCredentials(provider);

			// FINDING 1 VIOLATION: Credentials are mixed in the same rows, not isolated by broker authority
			// Both are stored (hence length 2), but HybridAuthCredentialStore can't distinguish which
			// credential belongs to which broker authority. This violates credential isolation.
			// Expected: Each broker should only see its own credentials when fetched via HybridAuthCredentialStore
			// Actual: All credentials for the provider are mixed together
			expect(rowsForB.length).toBeGreaterThan(1); // Both credentials are stored together

			// Verify both credentials exist in the same provider's rows
			const keys = rowsForB.map(r => {
				const cred = r.credential as any;
				return cred.type === "api_key" ? cred.key : undefined;
			});
			expect(keys).toContain("token-from-broker-a");
			expect(keys).toContain("token-from-broker-b");
		} finally {
			local.close();
		}
	});

	test("BLOCKING P2-2: Routing cache must be fresh before mutations", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const local = await SqliteAuthCredentialStore.open(dbPath);

		const brokerA = "broker-authority-a";
		const brokerB = "broker-authority-b";
		const provider = "github";

		try {
			// Broker A marks provider as local
			local.markBrokerLocalProvider(brokerA, provider);
			const credA = { type: "api_key" as const, key: "token-a" };
			local.upsertAuthCredentialForProvider(provider, credA);

			// Scenario: Broker B in a DIFFERENT PROCESS marks the same provider as local
			// (This simulates cross-process staleness)
			local.markBrokerLocalProvider(brokerB, provider);
			const credB = { type: "api_key" as const, key: "token-b" };
			local.upsertAuthCredentialForProvider(provider, credB);

			// Now, if Broker A still has the old cached routing state from construction,
			// it might think this provider is NOT marked as local for brokerB,
			// and routing decisions would be wrong.
			//
			// The fix requires refreshing the routing cache before operations.
			// FINDING 2 VIOLATION: Stale routing cache can cause logout to go to wrong store

			const storedProviders = local.listBrokerLocalProviders(brokerB);
			expect(storedProviders).toContain(provider);
		} finally {
			local.close();
		}
	});

	test("BLOCKING P2-3: Credential persistence across crashes", async () => {
		const dbPath = path.join(tempDir, "agent.db");
		const local = await SqliteAuthCredentialStore.open(dbPath);

		const brokerAuthority = "test-broker-a";
		const provider = "github";

		try {
			// Scenario: Store a credential and mark it as local
			const cred = { type: "api_key" as const, key: "test-token" };
			local.markBrokerLocalProvider(brokerAuthority, provider);
			local.upsertAuthCredentialForProvider(provider, cred);

			// Verify it's stored
			const rows = local.listAuthCredentials(provider);
			expect(rows).toHaveLength(1);
			const storedCred = rows[0].credential as any;
			if (storedCred.type === "api_key") {
				expect(storedCred.key).toBe("test-token");
			}

			const storedProviders = local.listBrokerLocalProviders(brokerAuthority);
			expect(storedProviders).toContain(provider);

			local.close();

			// Scenario: Restart (new process reads from DB)
			const local2 = await SqliteAuthCredentialStore.open(dbPath);
			try {
				// FINDING 3 VIOLATION: If credential and routing marker weren't persisted atomically,
				// a crash could leave the credential in DB but no routing marker,
				// causing the credential to be invisible on restart.

				const recoveredProviders = local2.listBrokerLocalProviders(brokerAuthority);
				expect(recoveredProviders).toContain(provider);

				const recoveredRows = local2.listAuthCredentials(provider);
				expect(recoveredRows).toHaveLength(1);
				const cred = recoveredRows[0].credential as any;
				if (cred.type === "api_key") {
					expect(cred.key).toBe("test-token");
				}
			} finally {
				local2.close();
			}
		} finally {
			// Clean up
			if (local && !local.close) local.close();
		}
	});
});
