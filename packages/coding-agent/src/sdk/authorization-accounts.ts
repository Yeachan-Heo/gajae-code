/**
 * Account management and credential import behind the secure-local
 * authorization controls. Nothing here returns a credential: accounts carry an
 * email, an organization or the last four characters of a key, and import
 * candidates carry their provider's redacted summary.
 */
import {
	type AuthStorage,
	CredentialImportUnsupportedError,
	type CredentialInventoryRecord,
	getProviderAuthDescriptor,
	resolveOAuthStorageProvider,
} from "@gajae-code/ai/core";
import { logger } from "@gajae-code/utils";
import type { Settings, SettingsAtomicPatch } from "../config/settings";
import { persistentPinRemovalPatches } from "../session/account-inventory";
import { EXTERNAL_PROVIDER_LABELS, type ImportableCredential } from "../setup/credential-import";

export interface AuthorizationAccount {
	/** Opaque account id for `auth.accounts.remove`. */
	id: string;
	kind: "api_key" | "oauth";
	/** An email, an organization, or `…last4` of a key; never a secret. */
	label: string;
	/** True only for the enabled credential requests would currently use at the provider's address. */
	active: boolean;
}

export interface AuthorizationAccountRemoved {
	provider: string;
	accountId: string;
	removed: true;
	catalogRefreshed: boolean;
}

/**
 * The account lives in an auth broker's store. Removal belongs to the broker host (as with
 * `gjc accounts logout`); nothing is changed here, pins included.
 */
export class AuthorizationBrokerManagedError extends Error {
	readonly code = "broker_managed";
	constructor() {
		super("This account is managed by the credential broker; remove it on the broker host.");
		this.name = "AuthorizationBrokerManagedError";
	}
}

export interface AuthorizationImportCandidate {
	/** Opaque id for `auth.import.apply`, valid until the next discovery. */
	id: string;
	provider: string;
	origin: string;
	label: string;
	kind: "api_key" | "oauth";
	expired?: true;
}

export interface AuthorizationImportResult {
	id: string;
	provider: string;
	/** `skipped-existing`: the provider already has a credential, which is kept unchanged. */
	/** `unsupported`: the credential store (an older auth broker) cannot import without risking an update. */
	outcome: "imported" | "skipped-existing" | "invalid" | "unsupported" | "failed";
}

export interface AuthorizationImportApplied {
	results: AuthorizationImportResult[];
	catalogRefreshed: boolean;
}

function displayLabel(text: string): string {
	const safe = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
	return safe.length > 120 ? `${safe.slice(0, 119)}…` : safe;
}

function accountLabel(auth: AuthStorage, row: CredentialInventoryRecord, apiKey: string | undefined): string {
	if (row.credentialKind === "api_key")
		return apiKey && apiKey.length >= 12 ? `API key …${displayLabel(apiKey.slice(-4))}` : "API key";
	// Not identityLabel: it can be an internal id (a Google Cloud project), not a name a person picked.
	// Imported OAuth metadata is untrusted, so a value carrying the row's own access or refresh token
	// is never shown. The check runs against the stored credential: the snapshot redacts the refresh.
	const identity = [row.email, row.organizationName].find(
		value => value && !auth.credentialRowExposedBy(row.provider, row.id, value),
	);
	return identity ? displayLabel(identity) : "Signed-in account";
}

export function listAccounts(
	auth: AuthStorage,
	provider: string,
	selected: ReadonlySet<number>,
): AuthorizationAccount[] {
	const storageProvider = resolveOAuthStorageProvider(provider);
	const apiKeys = new Map<number, string>();
	for (const entry of auth.exportSnapshot().credentials)
		if (entry.provider === storageProvider && entry.credential.type === "api_key")
			apiKeys.set(entry.id, entry.credential.key);
	return auth
		.listCredentialInventory(storageProvider)
		.filter(row => row.provider === storageProvider)
		.map(row => ({
			id: String(row.id),
			kind: row.credentialKind,
			label: accountLabel(auth, row, apiKeys.get(row.id)),
			active: !row.disabled && selected.has(row.id),
		}));
}

/**
 * Delete one stored credential from the local store. A row the local store cannot
 * remove belongs to an auth broker and is refused (`broker_managed`) untouched.
 *
 * A persistent pin naming the row is cleared first. If that settings write fails,
 * nothing has been removed and the call can be retried; if the delete then fails,
 * the previous pin is restored so the account stays selected. The reverse order
 * could leave a pin to a deleted row, which makes the provider unavailable at
 * startup. A numeric pin is cleared only when it was persisted for this same store.
 */
export async function removeAccount(
	auth: AuthStorage,
	settings: Settings,
	provider: string,
	accountId: string,
	activeStoreIdentity: string | undefined,
): Promise<void> {
	if (!/^-?[1-9][0-9]*$/.test(accountId)) throw new Error("Invalid account id");
	const id = Number(accountId);
	if (!Number.isSafeInteger(id)) throw new Error("Invalid account id");
	const storageProvider = resolveOAuthStorageProvider(provider);
	const inventory = auth.listCredentialInventory(storageProvider).filter(row => row.provider === storageProvider);
	if (!inventory.some(row => row.id === id)) throw new Error("Unknown account");
	// Listed but not locally removable: the store is a broker's (the TUI's /logout rule).
	const target = auth.listCredentialRemovalTargets(storageProvider).find(candidate => candidate.id === id);
	if (!target) throw new AuthorizationBrokerManagedError();
	const ids = new Set([id]);
	let removed = false;
	const rawPreviousPins = settings.get("auth.credentialPins");
	const previousPinsRecord =
		rawPreviousPins && typeof rawPreviousPins === "object" && !Array.isArray(rawPreviousPins)
			? (rawPreviousPins as Record<string, unknown>)
			: undefined;
	const previousPin =
		typeof previousPinsRecord?.[storageProvider] === "string"
			? (previousPinsRecord[storageProvider] as string)
			: undefined;
	const previousPinStoreIdentity = settings.get("auth.credentialPinStoreIdentity");
	let clearedPin = false;
	try {
		while (!removed) {
			await settings.commitAtomicBatchWithCurrent(current => {
				const patches = persistentPinRemovalPatches(current, storageProvider, inventory, ids, activeStoreIdentity);
				// A matching pin must be durably cleared first. Re-enter the writer lock
				// to catch any re-pin and delete only in a batch with no YAML write left.
				if (patches.length > 0) {
					clearedPin = true;
					return patches;
				}
				const result = auth.removeAuthCredentialsHard(storageProvider, [target]);
				if (result.kind !== "removed") throw new Error("Account inventory changed");
				removed = true;
				return [];
			});
		}
	} catch (error) {
		if (!removed) {
			if (clearedPin) {
				await settings.commitAtomicBatchWithCurrent(current => {
					const authRecord =
						current.auth && typeof current.auth === "object" && !Array.isArray(current.auth)
							? (current.auth as Record<string, unknown>)
							: undefined;
					const rawPins = authRecord?.credentialPins;
					const pins =
						rawPins && typeof rawPins === "object" && !Array.isArray(rawPins)
							? { ...(rawPins as Record<string, unknown>) }
							: {};
					if (previousPin === undefined) delete pins[storageProvider];
					else pins[storageProvider] = previousPin;
					const patches: SettingsAtomicPatch[] = [{ path: "auth.credentialPins", op: "set", value: pins }];
					if (previousPinStoreIdentity === undefined) {
						patches.push({ path: "auth.credentialPinStoreIdentity", op: "unset" });
					} else {
						patches.push({ path: "auth.credentialPinStoreIdentity", op: "set", value: previousPinStoreIdentity });
					}
					return patches;
				});
			}
			throw error;
		}
		// A failed lock release cannot undo the deletion. Let the caller refresh its catalog.
		logger.warn("SDK account removed but settings cleanup failed");
	}
}

export function importCandidate(id: string, credential: ImportableCredential): AuthorizationImportCandidate {
	const identity = credential.identity?.email ?? credential.identity?.accountId ?? credential.redactedToken;
	return {
		id,
		provider: credential.provider,
		origin: credential.origin,
		label: displayLabel(`${EXTERNAL_PROVIDER_LABELS[credential.provider]} · ${identity}`),
		kind: credential.kind,
		...(credential.kind === "oauth" && credential.expiresAt !== undefined && credential.expiresAt <= Date.now()
			? { expired: true as const }
			: {}),
	};
}

/**
 * A key may be imported only for a provider that reads stored keys: a Codex `OPENAI_API_KEY`
 * filed under `openai-codex` would replace its sign-ins and then never be used.
 */
export function isImportUsable(credential: ImportableCredential): boolean {
	return (
		credential.credential.type !== "api_key" ||
		getProviderAuthDescriptor(credential.provider).methods.apiKey !== undefined
	);
}

/**
 * Import each credential only where its provider has no credential row at all (disabled
 * included). The store decides that in the same transaction as the insert (the broker's,
 * for a broker store), so a row another client commits first is never updated or replaced.
 * A broker too old to decide atomically refuses with `unsupported` instead of falling back.
 */
export async function applyImports(
	auth: AuthStorage,
	owner: object | undefined,
	selected: readonly [string, ImportableCredential][],
): Promise<AuthorizationImportResult[]> {
	const results: AuthorizationImportResult[] = [];
	for (const [id, credential] of selected) {
		let outcome: AuthorizationImportResult["outcome"];
		if (!isImportUsable(credential)) {
			results.push({ id, provider: credential.provider, outcome: "invalid" });
			continue;
		}
		try {
			const result = await auth.importCredentialIfProviderEmpty(credential.provider, credential.credential, owner);
			outcome =
				result.reason === "inserted"
					? "imported"
					: result.reason === "skipped-invalid"
						? "invalid"
						: "skipped-existing";
		} catch (error) {
			outcome = error instanceof CredentialImportUnsupportedError ? "unsupported" : "failed";
		}
		results.push({ id, provider: credential.provider, outcome });
	}
	return results;
}
