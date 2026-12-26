import { logger } from "@gajae-code/utils";
import { withAtomicYamlConfigTransaction } from "./atomic-yaml-patch";
import type { ModelProfileMaterializationEvidenceSettings } from "./model-profile-ownership";

/** Serialize the final check and synchronous transcript append with durable settings writers. */
export async function withMaterializationEvidence(
	settings: ModelProfileMaterializationEvidenceSettings,
	publish: (snapshot: Readonly<Record<string, unknown>> | undefined) => void,
): Promise<void> {
	const path = settings.getGlobalConfigPath();
	if (path === null) return publish(undefined);
	let entered = false;
	let completed = false;
	try {
		await withAtomicYamlConfigTransaction(path, async ({ current }) => {
			entered = true;
			publish(current);
			completed = true;
		});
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
