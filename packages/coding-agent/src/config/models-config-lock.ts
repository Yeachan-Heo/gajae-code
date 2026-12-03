import type { AuthStorage, OAuthProviderId } from "@gajae-code/ai/core";
import { logger } from "@gajae-code/utils";
import { FileLockAcquireError, type FileLockOptions, withFileLock } from "./file-lock";

/**
 * Lock wait for writes that persist a credential the user already obtained (sign-in tokens or a
 * pasted key, imported credentials): ~30 s instead of the default ~5 s, so a provider-setup commit
 * in progress delays them rather than dropping them.
 */
export const PATIENT_MODELS_CONFIG_LOCK_WAIT: FileLockOptions = { retries: 300, retryDelayMs: 100 };

/** The models.yml lock stayed held past the wait; nothing was written and the write can be retried. */
export class ModelsConfigLockBusyError extends Error {
	constructor() {
		super("Provider settings are being saved; try again in a moment.");
		this.name = "ModelsConfigLockBusyError";
	}
}

/**
 * The one fence for credential writes: run `write` under the models.yml lock that provider setup
 * commits endpoints under, so a key cannot land between setup's stored-key check and its commit.
 * Every writer of provider credentials (SDK, TUI `/login`, CLI setup and imports) goes through
 * this. A lock held past the wait throws {@link ModelsConfigLockBusyError}. Where the lock cannot
 * be created (read-only or missing config directory) no setup commit can happen either, so the
 * write goes ahead without it. Without a models config path there is nothing to fence.
 */
export async function withModelsConfigWriteLock<T>(
	modelsPath: string | undefined,
	write: () => Promise<T>,
	options?: FileLockOptions,
): Promise<T> {
	if (!modelsPath) return write();
	let entered = false;
	try {
		return await withFileLock(
			modelsPath,
			() => {
				entered = true;
				return write();
			},
			options,
		);
	} catch (error) {
		if (entered) throw error;
		if (error instanceof FileLockAcquireError) throw new ModelsConfigLockBusyError();
		const code = (error as { code?: unknown }).code;
		if (code !== "EACCES" && code !== "EROFS" && code !== "ENOENT" && code !== "EPERM") throw error;
		logger.debug("models.yml lock unavailable; storing the credential without it", { code });
		return write();
	}
}

/**
 * `AuthStorage.login` with its credential writes fenced: only the final store takes the lock
 * (patient wait, ended by the login's own signal), never the prompts before it.
 */
export function loginWithModelsConfigLock(
	authStorage: AuthStorage,
	modelsPath: string | undefined,
	provider: OAuthProviderId,
	ctrl: Parameters<AuthStorage["login"]>[1],
	options: Omit<NonNullable<Parameters<AuthStorage["login"]>[2]>, "persist"> = {},
): Promise<void> {
	const lockOptions: FileLockOptions = {
		...PATIENT_MODELS_CONFIG_LOCK_WAIT,
		...(ctrl.signal ? { signal: ctrl.signal } : {}),
	};
	return authStorage.login(provider, ctrl, {
		...options,
		persist: write => withModelsConfigWriteLock(modelsPath, write, lockOptions),
	});
}
