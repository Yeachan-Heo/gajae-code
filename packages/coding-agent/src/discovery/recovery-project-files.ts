import * as path from "node:path";
import type { LoadContext } from "../capability/types";

/** Both paths are canonical and absolute. Windows path.relative folds even
 * case-sensitive siblings, so require the exact root spelling and boundary. */
export function isRecoveryProjectPath(root: string, target: string, separator: string = path.sep): boolean {
	return target === root || target.startsWith(root.endsWith(separator) ? root : root + separator);
}

type ProjectSettingsReader = (file: string) => Promise<string | null>;

// Keep this bridge independent of the provider graph. Settings needs it before
// discovery runs; only the unpublished recovery view pins project inputs.
const recoveryReaders = new WeakMap<NonNullable<LoadContext["settings"]>, ProjectSettingsReader>();

export async function withRecoveryProjectFiles<T>(
	view: NonNullable<LoadContext["settings"]>,
	read: ProjectSettingsReader,
	load: () => Promise<T>,
): Promise<T> {
	recoveryReaders.set(view, read);
	try {
		return await load();
	} finally {
		recoveryReaders.delete(view);
	}
}

export function recoveryProjectReader(ctx: LoadContext): ProjectSettingsReader | undefined {
	return !ctx.isolatedHome && ctx.settings ? recoveryReaders.get(ctx.settings) : undefined;
}
