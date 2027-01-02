import { type AuthCredentialStore, resolveOAuthStorageProvider } from "@gajae-code/ai/core";

export interface HostedChildCredentialScope {
	readonly provider: string;
	readonly credentialRowId: number;
}

/**
 * Restrict a shared credential store to a hosted child's one-row grant. Reads
 * only ever expose the inherited provider's granted row; row mutations are
 * checked and provider-wide mutations are rejected so the child cannot observe
 * or change another credential row through the store layer.
 */
export function createRowScopedAuthCredentialStore(
	store: AuthCredentialStore,
	scope: HostedChildCredentialScope,
): AuthCredentialStore {
	const provider = resolveOAuthStorageProvider(scope.provider);
	const rowId = scope.credentialRowId;
	if (!Number.isSafeInteger(rowId) || rowId < 1) {
		throw new Error("Hosted children require a valid persisted credential row.");
	}
	const matchesProvider = (candidate: string): boolean => resolveOAuthStorageProvider(candidate) === provider;
	const rejectProvider = (operation: string): never => {
		throw new Error(
			`Hosted child credential store cannot ${operation} outside its granted provider and credential row.`,
		);
	};
	const assertProvider = (candidate: string, operation: string): void => {
		if (!matchesProvider(candidate)) {
			throw new Error(`Hosted child credential store cannot ${operation} credentials for another provider.`);
		}
	};
	const rejectRow = (id: number, operation: string): void => {
		if (id !== rowId) {
			throw new Error(`Hosted child credential store cannot ${operation} a credential outside its granted row.`);
		}
	};
	const assertRemovalTarget = (target: { id: number; provider: string }): void => {
		if (target.id !== rowId || !matchesProvider(target.provider)) {
			throw new Error("Hosted child credential store cannot remove a credential outside its granted row.");
		}
	};

	const methods: Partial<AuthCredentialStore> = {
		listAuthCredentials(requested?: string) {
			if (requested !== undefined && !matchesProvider(requested)) return [];
			return store.listAuthCredentials(provider).filter(entry => entry.id === rowId);
		},
		updateAuthCredential(id, credential) {
			rejectRow(id, "update");
			return store.updateAuthCredential(id, credential);
		},
		deleteAuthCredential(id, disabledCause) {
			rejectRow(id, "delete");
			return store.deleteAuthCredential(id, disabledCause);
		},
		tryDisableAuthCredentialIfMatches(id, expectedData, disabledCause) {
			rejectRow(id, "disable");
			return store.tryDisableAuthCredentialIfMatches(id, expectedData, disabledCause);
		},
		replaceAuthCredentialsForProvider(providerName) {
			assertProvider(providerName, "replace");
			return rejectProvider("replace all provider credentials");
		},
		upsertAuthCredentialForProvider(providerName) {
			assertProvider(providerName, "upsert");
			return rejectProvider("upsert provider credentials");
		},
		upsertAuthCredentialForProviderIfAbsent(providerName) {
			assertProvider(providerName, "upsert");
			return rejectProvider("upsert provider credentials");
		},
		deleteAuthCredentialsForProvider(providerName) {
			assertProvider(providerName, "delete");
			rejectProvider("delete all provider credentials");
		},
	};

	const listInventory = store.listCredentialInventory;
	if (listInventory) {
		methods.listCredentialInventory = (
			requested?: string,
			options?: Parameters<NonNullable<AuthCredentialStore["listCredentialInventory"]>>[1],
		) => {
			if (requested !== undefined && !matchesProvider(requested)) return [];
			return listInventory.call(store, provider, options).filter(entry => entry.id === rowId);
		};
	}
	const listRemovalTargets = store.listCredentialRemovalTargets;
	if (listRemovalTargets) {
		methods.listCredentialRemovalTargets = (requested?: string) => {
			if (requested !== undefined && !matchesProvider(requested)) return [];
			return listRemovalTargets.call(store, provider).filter(target => target.id === rowId);
		};
	}
	const removeHard = store.removeAuthCredentialsHard;
	if (removeHard) {
		methods.removeAuthCredentialsHard = (providerName, targets) => {
			assertProvider(providerName, "remove");
			for (const target of targets) assertRemovalTarget(target);
			return removeHard.call(store, providerName, targets);
		};
	}
	const setOrganizationName = store.setOAuthOrganizationNameIfUnset;
	if (setOrganizationName) {
		methods.setOAuthOrganizationNameIfUnset = (id, organizationId, organizationName) => {
			rejectRow(id, "update");
			return setOrganizationName.call(store, id, organizationId, organizationName);
		};
	}
	const disableIfRevision = store.tryDisableAuthCredentialIfRevision;
	if (disableIfRevision) {
		methods.tryDisableAuthCredentialIfRevision = (id, expectedRevision, disabledCause) => {
			rejectRow(id, "disable");
			return disableIfRevision.call(store, id, expectedRevision, disabledCause);
		};
	}
	const insertIfEmpty = store.insertAuthCredentialIfProviderEmpty;
	if (insertIfEmpty) {
		methods.insertAuthCredentialIfProviderEmpty = providerName => {
			assertProvider(providerName, "insert");
			return rejectProvider("insert provider credentials");
		};
	}
	const replaceApiKeys = store.replaceApiKeysIfNoSignIn;
	if (replaceApiKeys) {
		methods.replaceApiKeysIfNoSignIn = providerName => {
			assertProvider(providerName, "replace");
			return rejectProvider("replace provider credentials");
		};
	}
	const bindUnbound = store.bindUnboundCredentialsToOrigin;
	if (bindUnbound) {
		methods.bindUnboundCredentialsToOrigin = providerName => {
			assertProvider(providerName, "bind");
			return rejectProvider("bind all provider credentials");
		};
	}
	const refreshOAuth = store.refreshOAuthCredential;
	if (refreshOAuth) {
		methods.refreshOAuthCredential = (
			providerName,
			credentialId,
			credential,
			signal,
			expectedRevision,
			rejectedAccessToken,
		) => {
			assertProvider(providerName, "refresh");
			rejectRow(credentialId, "refresh");
			return refreshOAuth.call(
				store,
				providerName,
				credentialId,
				credential,
				signal,
				expectedRevision,
				rejectedAccessToken,
			);
		};
	}
	const refreshMCPOAuth = store.refreshMCPOAuthCredential;
	if (refreshMCPOAuth) {
		methods.refreshMCPOAuthCredential = (credentialId, credential, client, signal) => {
			rejectRow(credentialId, "refresh MCP");
			return refreshMCPOAuth.call(store, credentialId, credential, client, signal);
		};
	}
	const claimRefreshLease = store.claimOAuthRefreshLease;
	if (claimRefreshLease) {
		methods.claimOAuthRefreshLease = (
			credentialId,
			expectedRefresh,
			force,
			owner,
			nowMs,
			leaseMs,
			expectedRevision,
			rejectedAccessToken,
		) => {
			rejectRow(credentialId, "claim a refresh lease for");
			return claimRefreshLease.call(
				store,
				credentialId,
				expectedRefresh,
				force,
				owner,
				nowMs,
				leaseMs,
				expectedRevision,
				rejectedAccessToken,
			);
		};
	}
	const completeRefreshLease = store.completeOAuthRefreshLease;
	if (completeRefreshLease) {
		methods.completeOAuthRefreshLease = (lease, credential) => {
			rejectRow(lease.credentialId, "complete a refresh lease for");
			return completeRefreshLease.call(store, lease, credential);
		};
	}
	const markRejectedRefresh = store.markRejectedOAuthRefreshAttempt;
	if (markRejectedRefresh) {
		methods.markRejectedOAuthRefreshAttempt = lease => {
			rejectRow(lease.credentialId, "mark a refresh rejection for");
			return markRejectedRefresh.call(store, lease);
		};
	}
	const releaseRefreshLease = store.releaseOAuthRefreshLease;
	if (releaseRefreshLease) {
		methods.releaseOAuthRefreshLease = lease => {
			rejectRow(lease.credentialId, "release a refresh lease for");
			return releaseRefreshLease.call(store, lease);
		};
	}
	const prepareForRequest = store.prepareForRequest;
	if (prepareForRequest) {
		methods.prepareForRequest = (credentialId, opts) => {
			rejectRow(credentialId, "prepare");
			return prepareForRequest.call(store, credentialId, opts);
		};
	}
	const peekUsagePresentation = store.peekCachedUsagePresentation;
	if (peekUsagePresentation) {
		methods.peekCachedUsagePresentation = (providerName, credentialId) => {
			assertProvider(providerName, "read usage for");
			rejectRow(credentialId, "read usage for");
			return peekUsagePresentation.call(store, providerName, credentialId);
		};
	}
	const peekUsageRefusal = store.peekCachedUsageRefusal;
	if (peekUsageRefusal) {
		methods.peekCachedUsageRefusal = (providerName, credentialId) => {
			assertProvider(providerName, "read usage for");
			rejectRow(credentialId, "read usage for");
			return peekUsageRefusal.call(store, providerName, credentialId);
		};
	}
	const recordUsageRefusal = store.recordCredentialUsageRefusal;
	if (recordUsageRefusal) {
		methods.recordCredentialUsageRefusal = (providerName, credentialId, refusal) => {
			assertProvider(providerName, "record usage for");
			rejectRow(credentialId, "record usage for");
			return recordUsageRefusal.call(store, providerName, credentialId, refusal);
		};
	}
	const recordUsagePresentation = store.recordUsagePresentation;
	if (recordUsagePresentation) {
		methods.recordUsagePresentation = observation => {
			assertProvider(observation.provider, "record usage for");
			rejectRow(observation.credentialId, "record usage for");
			return recordUsagePresentation.call(store, observation);
		};
	}
	const peekCredentialHealth = store.peekCachedCredentialHealth;
	if (peekCredentialHealth) {
		methods.peekCachedCredentialHealth = (providerName, credentialId) => {
			assertProvider(providerName, "read health for");
			rejectRow(credentialId, "read health for");
			return peekCredentialHealth.call(store, providerName, credentialId);
		};
	}
	const recordCredentialHealth = store.recordCredentialHealth;
	if (recordCredentialHealth) {
		methods.recordCredentialHealth = (providerName, credentialId, health) => {
			assertProvider(providerName, "record health for");
			rejectRow(credentialId, "record health for");
			return recordCredentialHealth.call(store, providerName, credentialId, health);
		};
	}
	const recordCredentialUsage = store.recordCredentialUsage;
	if (recordCredentialUsage) {
		methods.recordCredentialUsage = (providerName, credentialId, report) => {
			assertProvider(providerName, "record usage for");
			rejectRow(credentialId, "record usage for");
			return recordCredentialUsage.call(store, providerName, credentialId, report);
		};
	}
	const getUsageReport = store.getUsageReport;
	if (getUsageReport) {
		methods.getUsageReport = (providerName, credential, signal) => {
			assertProvider(providerName, "read usage for");
			return getUsageReport.call(store, providerName, credential, signal);
		};
	}
	const fetchUsageReportsForProvider = store.fetchUsageReportsForProvider;
	if (fetchUsageReportsForProvider) {
		methods.fetchUsageReportsForProvider = (providerName, signal) => {
			assertProvider(providerName, "fetch usage for");
			return fetchUsageReportsForProvider.call(store, providerName, signal);
		};
	}
	const markCredentialSuspect = store.markCredentialSuspect;
	if (markCredentialSuspect) {
		methods.markCredentialSuspect = (credentialId, opts) => {
			rejectRow(credentialId, "mark suspect");
			return markCredentialSuspect.call(store, credentialId, opts);
		};
	}
	const disableRemote = store.disableAuthCredentialRemote;
	if (disableRemote) {
		methods.disableAuthCredentialRemote = (credentialId, disabledCause, signal, expectedRevision) => {
			rejectRow(credentialId, "disable");
			return disableRemote.call(store, credentialId, disabledCause, signal, expectedRevision);
		};
	}
	const upsertRemote = store.upsertAuthCredentialRemote;
	if (upsertRemote) {
		methods.upsertAuthCredentialRemote = providerName => {
			assertProvider(providerName, "upsert");
			return rejectProvider("upsert provider credentials");
		};
	}
	const upsertRemoteIfAbsent = store.upsertAuthCredentialRemoteIfAbsent;
	if (upsertRemoteIfAbsent) {
		methods.upsertAuthCredentialRemoteIfAbsent = providerName => {
			assertProvider(providerName, "upsert");
			return rejectProvider("upsert provider credentials");
		};
	}
	const insertRemoteIfEmpty = store.insertAuthCredentialRemoteIfProviderEmpty;
	if (insertRemoteIfEmpty) {
		methods.insertAuthCredentialRemoteIfProviderEmpty = providerName => {
			assertProvider(providerName, "insert");
			return rejectProvider("insert provider credentials");
		};
	}
	const replaceRemote = store.replaceAuthCredentialsRemote;
	if (replaceRemote) {
		methods.replaceAuthCredentialsRemote = providerName => {
			assertProvider(providerName, "replace");
			return rejectProvider("replace all provider credentials");
		};
	}
	const deleteRemote = store.deleteAuthCredentialsRemote;
	if (deleteRemote) {
		methods.deleteAuthCredentialsRemote = providerName => {
			assertProvider(providerName, "delete");
			return rejectProvider("delete all provider credentials");
		};
	}

	return new Proxy(store, {
		get(target, property) {
			if (typeof property === "string" && Object.hasOwn(methods, property)) {
				return methods[property as keyof AuthCredentialStore];
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
