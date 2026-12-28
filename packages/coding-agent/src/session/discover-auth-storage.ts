import { getAgentDbPath, getAgentDir, logger, safeErrorDescription } from "@gajae-code/utils";
import { asConfigDatabaseError } from "../config/machine-identity";
import { resolveApiKeyConfigValue } from "../config/resolve-config-value";
import {
	AuthBrokerClient,
	AuthStorage,
	HybridAuthCredentialStore,
	inspectBrokerLocalRecoveryState,
	RemoteAuthCredentialStore,
	SqliteAuthCredentialStore,
} from "./auth-storage";
import { createRowScopedAuthCredentialStore, type HostedChildCredentialScope } from "./row-scoped-credential-store";
import {
	brokerCredentialStoreIdentity,
	resolveStartupAuthConfig,
	type StartupAuthConfigSnapshot,
	startupAuthConfigError,
} from "./startup-auth-config";

export function sanitizeProviderForLog(provider: string): string {
	const sanitized = provider.replace(/[^\x20-\x7e]/g, "?").slice(0, 128);
	return sanitized.length > 0 ? sanitized : "<empty>";
}

export function attachStartupCleanupDiagnostic(primary: unknown, cleanup: unknown): unknown {
	const diagnostic = { code: "STARTUP_RESOURCE_CLEANUP_FAILED" as const, cause: cleanup };
	if (primary && (typeof primary === "object" || typeof primary === "function")) {
		try {
			Object.defineProperty(primary, "startupCleanupDiagnostic", {
				value: diagnostic,
				enumerable: false,
				configurable: true,
			});
			if ((primary as { startupCleanupDiagnostic?: unknown }).startupCleanupDiagnostic === diagnostic) {
				return primary;
			}
		} catch {
			// Frozen or hostile proxy errors retain their original message in this typed wrapper.
		}
	}
	const wrapped = new AggregateError([primary, cleanup], safeErrorDescription(primary), { cause: primary });
	Object.defineProperty(wrapped, "startupCleanupDiagnostic", {
		value: diagnostic,
		enumerable: false,
		configurable: true,
	});
	return wrapped;
}

async function reloadDiscoveredAuthStorage(storage: AuthStorage): Promise<AuthStorage> {
	try {
		await storage.reload();
	} catch (error) {
		try {
			storage.close();
		} catch (cleanupError) {
			throw attachStartupCleanupDiagnostic(error, cleanupError);
		}
		throw error;
	}
	return storage;
}

/**
 * Two preference entries can name one stored account through different selectors (`email:` and `account:` for the
 * same login). Only the loaded rows reveal that, so the startup-config check finishes here and fails closed like any
 * other invalid preference list.
 */
function rejectDuplicateCredentialPreferences(storage: AuthStorage, agentDir: string): AuthStorage {
	const duplicates = storage.findDuplicateCredentialPreferences();
	if (duplicates.length === 0) return storage;
	logger.warn("Configured credential preferences name one account twice", {
		providers: duplicates.map(({ provider }) => sanitizeProviderForLog(provider)),
	});
	const error = startupAuthConfigError(agentDir, "invalid-credential-preferences");
	try {
		storage.close();
	} catch (cleanupError) {
		throw attachStartupCleanupDiagnostic(error, cleanupError);
	}
	throw error;
}

/**
 * Create an AuthStorage instance.
 *
 * Default: local SQLite store at `<agentDir>/agent.db`.
 *
 * Broker mode: when `GJC_AUTH_BROKER_URL` is set, credentials are pulled from
 * a remote auth-broker over the wire. Refresh tokens never leave the broker;
 * the client receives access tokens with `refresh = "__remote__"` and calls
 * back into the broker through the {@link AuthStorageOptions.refreshOAuthCredential}
 * override to re-mint access tokens when needed.
 */
export async function discoverAuthStorage(
	agentDir: string = getAgentDir(),
	startupAuth?: StartupAuthConfigSnapshot,
	credentialScope?: HostedChildCredentialScope,
): Promise<AuthStorage> {
	const resolvedStartupAuth = startupAuth ?? (await resolveStartupAuthConfig(agentDir));
	const brokerConfig = resolvedStartupAuth.broker;
	const credentialRankingMode = resolvedStartupAuth.credentialRankingMode;
	const credentialPreferences = resolvedStartupAuth.credentialPreferences;
	if (brokerConfig) {
		const client = new AuthBrokerClient({ url: brokerConfig.url, token: brokerConfig.token });
		const dbPath = getAgentDbPath(agentDir);
		// Inspect without creating or writing local SQLite: broker-only startup must not
		// require a writable agent directory when no local fallback/recovery state exists.
		const localInspection = await inspectBrokerLocalRecoveryState(dbPath);
		let localStore: SqliteAuthCredentialStore | undefined;
		if (localInspection.hasRecoveryState) {
			localStore = await SqliteAuthCredentialStore.open(dbPath);
		}
		const snapshotOutcome = await client.fetchSnapshot().then(
			result =>
				result.status === 200
					? { ok: true as const, snapshot: result.snapshot }
					: { ok: false as const, error: new Error("Auth broker returned no initial snapshot") },
			error => ({ ok: false as const, error }),
		);
		if (!snapshotOutcome.ok && !localInspection.hasRecoveryState) {
			localStore?.close();
			throw snapshotOutcome.error;
		}
		if (!snapshotOutcome.ok) {
			logger.warn("Auth broker unavailable at startup; loading persisted local fallback credentials", {
				error:
					snapshotOutcome.error instanceof Error ? snapshotOutcome.error.message : String(snapshotOutcome.error),
			});
		}
		const brokerStore = new RemoteAuthCredentialStore({
			client,
			...(snapshotOutcome.ok ? { initialSnapshot: snapshotOutcome.snapshot } : {}),
		});
		// Wrap broker store with HybridAuthCredentialStore to provide local fallback
		// when the broker doesn't serve a provider's credentials.
		let storage: AuthStorage;
		try {
			const hybridStore = new HybridAuthCredentialStore({
				broker: brokerStore,
				...(localStore ? { local: localStore } : { localPath: dbPath }),
			});
			const store = credentialScope ? createRowScopedAuthCredentialStore(hybridStore, credentialScope) : hybridStore;
			// Report unresolved revocations; the broker protocol cannot safely replay ID-only disables.
			await hybridStore.retryPendingRevocations();
			storage = new AuthStorage(store, {
				configValueResolver: resolveApiKeyConfigValue,
				sourceLabel: `broker ${brokerConfig.url}`,
				credentialRankingMode,
				credentialPreferences,
				credentialStoreIdentity: brokerCredentialStoreIdentity(brokerConfig.url, brokerStore.brokerIncarnation),
			});
		} catch (error) {
			try {
				localStore?.close();
			} finally {
				brokerStore.close();
			}
			throw error;
		}
		return rejectDuplicateCredentialPreferences(await reloadDiscoveredAuthStorage(storage), agentDir);
	}
	const dbPath = getAgentDbPath(agentDir);
	let storage: AuthStorage;
	try {
		if (credentialScope) {
			const localStore = await SqliteAuthCredentialStore.open(dbPath);
			const store = createRowScopedAuthCredentialStore(localStore, credentialScope);
			storage = new AuthStorage(store, {
				configValueResolver: resolveApiKeyConfigValue,
				sourceLabel: `local ${dbPath}`,
				credentialRankingMode,
				credentialPreferences,
				credentialStoreIdentity: resolvedStartupAuth.credentialStoreIdentity,
			});
		} else {
			storage = await AuthStorage.create(dbPath, {
				configValueResolver: resolveApiKeyConfigValue,
				sourceLabel: `local ${dbPath}`,
				credentialRankingMode,
				credentialPreferences,
				credentialStoreIdentity: resolvedStartupAuth.credentialStoreIdentity,
			});
		}
	} catch (error) {
		// A read-only home (or agent dir) fails here first at startup (#8074). With an
		// existing database the denial surfaces as a SQLite code instead of an errno.
		throw (await asConfigDatabaseError(error, dbPath)) ?? error;
	}
	return rejectDuplicateCredentialPreferences(await reloadDiscoveredAuthStorage(storage), agentDir);
}
