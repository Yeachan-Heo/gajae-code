import { postmortem } from "@gajae-code/utils";
import { isSessionCredentialPinBlocking } from "../config/model-profile-activation";
import { validateSettingPatch } from "../config/settings-schema";
import type { CreateAgentSessionResult } from "./session";

export { operatorErrorMessage } from "../session/operator-error-message";

/** Credential-aware local catalog, including session-pin failures. */
export function getEmbeddedAvailableModels(session: CreateAgentSessionResult["session"]) {
	return session
		.getAvailableModels()
		.filter(
			model => !isSessionCredentialPinBlocking(session.modelRegistry, model.provider, session.credentialSessionId),
		);
}

/** Public validation without exposing mutable schema definitions or granting write authority. */
export function validateEmbeddedConfigPatch(patch: Record<string, unknown>): Array<{ path: string; detail: string }> {
	return validateSettingPatch(patch);
}

/** Process-entrypoint cleanup, run by the shared postmortem handler that owns signal exit status. */
export function registerEmbeddedProcessCleanup(name: string, cleanup: () => void | Promise<void>): () => void {
	// The process handler can already have queued a late registration for the
	// next microtask, in which case its own unregister function is a no-op.
	let cancelled = false;
	const unregister = postmortem.register(name, () => {
		if (!cancelled) return cleanup();
	});
	return () => {
		if (cancelled) return;
		cancelled = true;
		unregister();
	};
}
