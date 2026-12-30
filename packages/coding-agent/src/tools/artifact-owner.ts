import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

/** Pin the initiating session across work that precedes output allocation. */
export function captureToolArtifactOwner(
	session: ToolSession,
	options?: { allowRelocation?: boolean; denial?: string },
): () => void {
	const owner = session.getArtifactOwnerToken?.();
	const file = session.getSessionFile?.();
	const id = session.getSessionId?.();
	const generation = session.getSessionIdentityGeneration?.();
	// Detached tasks follow cwd moves only when both manager and transcript are pinned.
	const checkFile = !options?.allowRelocation || owner === undefined || generation === undefined;
	return () => {
		if (
			session.getArtifactOwnerToken?.() !== owner ||
			(checkFile && session.getSessionFile?.() !== file) ||
			session.getSessionId?.() !== id ||
			session.getSessionIdentityGeneration?.() !== generation
		) {
			throw new ToolError(options?.denial ?? "Tool session owner changed");
		}
	};
}
