import * as path from "node:path";
import { authorizedArtifactsDirsFromContext } from "../internal-urls/registry-helpers";
import type { ResolveContext } from "../internal-urls/types";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

/** Hand the protocol only read authority. Check session ownership again at the actual delivery boundary. */
export function artifactReadContext(session: ToolSession) {
	// An adopted manager can outlive a transcript switch, even one back to the same ID.
	const generation = session.getSessionIdentityGeneration?.();
	const sessionId = session.getSessionId?.();
	const manager = session.getArtifactManager?.();
	const snapshotRoot = session.getArtifactManager && !manager ? session.getSnapshotArtifactsDir?.() : undefined;
	const denied = () => new ToolError("Session artifact read is not authorized");
	if (session.getArtifactManager && !manager && (!snapshotRoot || session.getArtifactsDir?.() !== snapshotRoot))
		throw denied();
	// Namespace managers retain read authority but deliberately hide their writable store.
	const managed = manager && (manager.getManagedRootAuthority() || manager.getAttemptId() !== undefined);
	function assertManager() {
		if (session.getArtifactManager?.() !== manager) throw denied();
		if (manager) {
			const allowed = session.isArtifactManagerAuthorized?.(manager);
			if (managed ? !allowed : allowed === false) throw denied();
		} else if (
			snapshotRoot &&
			(session.getSnapshotArtifactsDir?.() !== snapshotRoot || session.getArtifactsDir?.() !== snapshotRoot)
		) {
			throw denied();
		}
		if (session.getSessionId?.() !== sessionId || session.getSessionIdentityGeneration?.() !== generation)
			throw denied();
	}
	if (manager && !managed) assertManager();
	let checkDelivery: (() => void) | undefined;
	const context: ResolveContext = {
		getArtifactsDir: () => snapshotRoot ?? session.getArtifactsDir?.() ?? null,
		getAuthorizedArtifactsDirs: () => (snapshotRoot ? [] : (session.getAuthorizedArtifactsDirs?.() ?? [])),
		...(manager &&
			managed && {
				managedArtifactReader: {
					root: manager.dir,
					capture: manager.captureManagedRead.bind(manager),
					assertAuthorized: assertManager,
				},
			}),
		bindArtifactDelivery: check => {
			checkDelivery = check;
		},
	};
	return {
		context,
		validate(sourcePath: string | undefined) {
			const root = context.managedArtifactReader?.root ?? (sourcePath && path.dirname(path.resolve(sourcePath)));
			if (!root || !authorizedArtifactsDirsFromContext(context).includes(path.resolve(root))) throw denied();
			assertManager();
			checkDelivery?.();
		},
	};
}
