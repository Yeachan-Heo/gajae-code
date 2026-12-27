import { logger, resolveEquivalentPath } from "@gajae-code/utils";
import { withAtomicYamlConfigTransaction } from "./atomic-yaml-patch";
import type { Settings } from "./settings";

/** A copied transcript keeps the same session ID, but cannot reuse the original file's receipt. */
export function modelProfileMaterializationTranscriptIdentity(sessionFile: string | undefined): string | undefined {
	if (typeof sessionFile !== "string" || sessionFile.trim() === "") return undefined;
	return resolveEquivalentPath(sessionFile);
}

/** Serialize the final check and synchronous transcript append with durable settings writers. */
export async function withMaterializationEvidence(
	settings: Settings,
	publish: (
		snapshot: Readonly<Record<string, unknown>> | undefined,
		enabledModels: string[],
		disabledProviders: string[],
	) => void,
): Promise<void> {
	const path = settings.getGlobalConfigPath();
	if (path === null) return publish(undefined, settings.get("enabledModels"), settings.get("disabledProviders"));
	let entered = false;
	let completed = false;
	try {
		await withAtomicYamlConfigTransaction(path, global =>
			settings.withRecoveryModelPolicy(global, (snapshot, enabledModels, disabledProviders) => {
				entered = true;
				publish(snapshot, enabledModels, disabledProviders);
				completed = true;
			}),
		);
	} catch (error) {
		// Never downgrade a transcript failure (including an aggregate with a release error).
		if (entered && !completed) throw error;
		// Unavailable evidence skips optional recovery. A release error after publication
		// must not roll back an adopted session or retry its already committed append.
		logger.warn(
			completed
				? "Could not release profile recovery lock"
				: "Skipping profile recovery: durable evidence unavailable",
			{ error },
		);
	}
}
