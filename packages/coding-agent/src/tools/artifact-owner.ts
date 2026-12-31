import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

const ARTIFACT_OWNER_URL = /^(?:artifact|agent):\/\//i;

interface ArtifactDirectories {
	getArtifactsDir: () => string | null;
	getAuthorizedArtifactsDirs: () => readonly string[];
}

interface ToolArtifactUrlOwner extends ArtifactDirectories {
	assert: () => void;
}

/** Protocol readers can ask for the roots again after I/O. Check before invoking either getter. */
export function guardArtifactDirectories(
	source: Partial<ArtifactDirectories>,
	assert: () => void,
): ArtifactDirectories {
	return {
		getArtifactsDir() {
			assert();
			return source.getArtifactsDir?.() ?? null;
		},
		getAuthorizedArtifactsDirs() {
			assert();
			return source.getAuthorizedArtifactsDirs?.() ?? [];
		},
	};
}

function isArtifactOwnerUrl(input: string): boolean {
	const trimmed = input.trim();
	const unquoted =
		trimmed.length > 1 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
	return ARTIFACT_OWNER_URL.test(unquoted);
}

/** Bind the initiating owner to artifact-backed URL reads and the directory getters they consult. */
export function captureArtifactUrlOwner(
	session: ToolSession,
	paths: readonly string[],
	options?: { allowRelocation?: boolean; denial?: string },
): ToolArtifactUrlOwner | undefined {
	if (!paths.some(isArtifactOwnerUrl)) return undefined;
	const assert = captureToolArtifactOwner(session, options);
	return { assert, ...guardArtifactDirectories(session, assert) };
}

/** Pin the initiating session across work that precedes output allocation. */
export function captureToolArtifactOwner(
	session: ToolSession,
	options?: { allowRelocation?: boolean; denial?: string },
): () => void {
	// Older ToolSession adapters expose no artifact ownership identity. Their
	// captured publication still fences writes; do not fail retained execution on
	// transcript identity changes that this adapter cannot distinguish from a move.
	if (session.getArtifactOwnerToken === undefined && session.getSessionIdentityGeneration === undefined) {
		return () => {};
	}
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
