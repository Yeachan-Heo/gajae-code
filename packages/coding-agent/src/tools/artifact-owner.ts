import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

/** Pin the initiating session across work that precedes output allocation. */
export function captureToolArtifactOwner(session: ToolSession): () => void {
	const owner = session.getArtifactOwnerToken?.();
	const file = session.getSessionFile?.();
	const id = session.getSessionId?.();
	const generation = session.getSessionIdentityGeneration?.();
	return () => {
		if (
			session.getArtifactOwnerToken?.() !== owner ||
			session.getSessionFile?.() !== file ||
			session.getSessionId?.() !== id ||
			session.getSessionIdentityGeneration?.() !== generation
		) {
			throw new ToolError("Tool session owner changed");
		}
	};
}
